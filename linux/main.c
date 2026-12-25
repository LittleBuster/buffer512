#include "ui.h"
#include "auth.h"
#include "bundle.h"
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>

typedef struct json_object Json;
static GSubprocess *child;
static GDataInputStream *incoming;
static GOutputStream *outgoing;
static GCancellable *cancel_io;
static GQueue lines = G_QUEUE_INIT;
static GtkClipboard *board;
static gboolean quitting, broken;
static guint next_seq;

void bridge_quit(void) {
    quitting = TRUE;
    if (gtk_main_level()) gtk_main_quit();
}

void bridge_open_release(void) {
    gtk_show_uri_on_window(ui_window(), "https://github.com/LittleBuster/buffer512/releases/latest",
                           GDK_CURRENT_TIME, NULL);
}

static void failed(void) {
    if (quitting || broken) return;
    broken = TRUE;
    GtkWidget *dialog = gtk_message_dialog_new(ui_window(), GTK_DIALOG_MODAL, GTK_MESSAGE_ERROR,
        GTK_BUTTONS_CLOSE, "Встроенный Node.js не отвечает. Перезапусти приложение.");
    gtk_dialog_run(GTK_DIALOG(dialog));
    gtk_widget_destroy(dialog);
    bridge_quit();
}

static void write_next(void);
static void written(GObject *stream, GAsyncResult *result, gpointer data) {
    (void)data;
    gboolean ok = g_output_stream_write_all_finish(G_OUTPUT_STREAM(stream), result, NULL, NULL);
    g_free(g_queue_pop_head(&lines));
    if (!ok) failed();
    else if (!quitting && !g_queue_is_empty(&lines)) write_next();
}

static void write_next(void) {
    const char *s = g_queue_peek_head(&lines);
    g_output_stream_write_all_async(outgoing, s, strlen(s), G_PRIORITY_DEFAULT, cancel_io,
                                    written, NULL);
}

static void send_message(Json *msg) {
    if (!quitting && !broken) {
        const char *json = json_object_to_json_string_ext(msg, JSON_C_TO_STRING_PLAIN);
        g_queue_push_tail(&lines, g_strconcat(json, "\n", NULL));
        if (lines.length == 1) write_next();
    }
    json_object_put(msg);
}

guint bridge_send(const char *action, const char *text) {
    if (quitting || broken) return 0;
    if (++next_seq == 0) ++next_seq;
    Json *msg = json_object_new_object();
    json_object_object_add(msg, "seq", json_object_new_int64(next_seq));
    json_object_object_add(msg, "action", json_object_new_string(action));
    if (text) json_object_object_add(msg, "text", json_object_new_string(text));
    send_message(msg);
    return next_seq;
}

typedef struct { gint64 id; gsize limit; } Read;
static void clipboard_reply(gint64 id, gboolean ok, const char *text) {
    Json *msg = json_object_new_object();
    json_object_object_add(msg, "clipboard", json_object_new_string("reply"));
    json_object_object_add(msg, "id", json_object_new_int64(id));
    json_object_object_add(msg, "ok", json_object_new_boolean(ok));
    if (text) json_object_object_add(msg, "text", json_object_new_string(text));
    send_message(msg);
}

static void clipboard_read(GtkClipboard *source, const char *text, gpointer data) {
    (void)source;
    Read *request = data;
    gboolean usable = text && strlen(text) <= request->limit && g_utf8_validate(text, -1, NULL);
    clipboard_reply(request->id, TRUE, usable ? text : "");
    g_free(request);
}

static void dispatch(Json *msg) {
    const char *operation = json_object_get_string(json_object_object_get(msg, "clipboard"));
    if (!operation) {
        auth_reply(msg);
        ui_reply(msg);
        return;
    }
    gint64 id = json_object_get_int64(json_object_object_get(msg, "id"));
    if (!strcmp(operation, "read")) {
        int limit = json_object_get_int(json_object_object_get(msg, "limit"));
        Read *request = g_new(Read, 1);
        request->id = id;
        request->limit = CLAMP(limit, 0, 65536);
        gtk_clipboard_request_text(board, clipboard_read, request);
    } else {
        const char *text = json_object_get_string(json_object_object_get(msg, "text"));
        gboolean ok = !strcmp(operation,"write") && text && strlen(text) <= 262144;
        if (ok) gtk_clipboard_set_text(board, text, -1);
        clipboard_reply(id, ok, NULL);
    }
}

static void read_next(void);
static void read_line(GObject *source, GAsyncResult *result, gpointer data) {
    (void)data;
    gsize length = 0;
    g_autofree char *line = g_data_input_stream_read_line_finish(
        G_DATA_INPUT_STREAM(source), result, &length, NULL);
    if (quitting) return;
    if (!line || length > 2 * 1024 * 1024) { failed(); return; }
    Json *msg = json_tokener_parse(line);
    if (!json_object_is_type(msg, json_type_object)) {
        if (msg) json_object_put(msg);
        failed();
        return;
    }
    dispatch(msg);
    json_object_put(msg);
    if (!quitting) read_next();
}
static void read_next(void) {
    g_data_input_stream_read_line_async(incoming, G_PRIORITY_DEFAULT, cancel_io, read_line, NULL);
}

static void child_stopped(GObject *source, GAsyncResult *result, gpointer data) {
    g_subprocess_wait_finish(G_SUBPROCESS(source), result, NULL);
    g_main_loop_quit(data);
}

static gboolean force_stop(gpointer data) {
    g_subprocess_force_exit(G_SUBPROCESS(data));
    return G_SOURCE_REMOVE;
}

/* Give Node a chance to stop a pending Git/SSH process group. Avoid dispatching
 * UI callbacks on the already destroyed window while waiting. */
static void stop_runtime(void) {
    g_autoptr(GMainContext) context = g_main_context_new();
    g_autoptr(GMainLoop) loop = g_main_loop_new(context, FALSE);
    g_autoptr(GSource) timeout = g_timeout_source_new(1500);
    g_main_context_push_thread_default(context);
    g_source_set_callback(timeout, force_stop, child, NULL);
    g_source_attach(timeout, context);
    g_subprocess_send_signal(child, SIGTERM);
    g_subprocess_wait_async(child, NULL, child_stopped, loop);
    g_main_loop_run(loop);
    g_source_destroy(timeout);
    g_main_context_pop_thread_default(context);
}

int main(int argc, char **argv) {
    if (argc == 2 && !strcmp(argv[1], "--version")) { puts(CLIP_VERSION); return 0; }
    if (argc == 2 && !strcmp(argv[1], "--license")) { bundle_print_license(); return 0; }
    gboolean test = argc == 2 && !strcmp(argv[1], "--self-test");
    g_set_prgname("buffer512");
    g_set_application_name("Буфер 512");
    if (!test && !gtk_init_check(NULL, NULL)) {
        g_printerr("Нужен графический сеанс Ubuntu.\n");
        return 1;
    }
    g_autoptr(GError) error = NULL;
    if (!bundle_prepare(&error)) {
        g_printerr("%s\n", error->message);
        return 1;
    }
    g_autoptr(GSubprocessLauncher) launcher = g_subprocess_launcher_new(test ? G_SUBPROCESS_FLAGS_NONE :
        G_SUBPROCESS_FLAGS_STDIN_PIPE | G_SUBPROCESS_FLAGS_STDOUT_PIPE);
    // Launch a known runtime and script without inheriting Node startup switches or tokens.
    char *env[] = { "PATH=/usr/bin:/bin", "LANG=C.UTF-8", NULL };
    g_subprocess_launcher_set_environ(launcher, env);
    // Keep the original file pinned even if an update replaces its pathname.
    // The Node guest reads each compressed tool only when it is first needed.
    int exe_fd = open("/proc/self/exe", O_RDONLY | O_CLOEXEC);
    if (exe_fd < 0) {
        g_printerr("Не удалось открыть встроенные инструменты LLVM.\n");
        bundle_cleanup();
        return 1;
    }
    g_subprocess_launcher_take_fd(launcher, exe_fd, 3);
    g_subprocess_launcher_setenv(launcher, "B512_LLVM_FD", "3", TRUE);
    g_subprocess_launcher_setenv(launcher, "HOME", g_get_home_dir(), TRUE);
    // Let Git contact the desktop SSH agent without inheriting shell startup
    // options or secret-bearing environment variables.
    const char *agent = g_getenv("SSH_AUTH_SOCK");
    if (!test && agent && g_path_is_absolute(agent))
        g_subprocess_launcher_setenv(launcher, "SSH_AUTH_SOCK", agent, TRUE);
    g_subprocess_launcher_set_cwd(launcher, g_get_home_dir());
    gboolean wayland = !test && g_str_has_prefix(G_OBJECT_TYPE_NAME(gdk_display_get_default()), "GdkWayland");
    child = g_subprocess_launcher_spawn(launcher, &error, bundle_node(), bundle_js(), "--gtk-native",
                                       test ? "--self-test" : wayland ? "--wayland" : NULL, NULL);
    if (!child) {
        g_printerr("Ошибка запуска Node.js. %s\n", error->message);
        bundle_cleanup();
        return 1;
    }
    if (test) {
        broken = !g_subprocess_wait_check(child, NULL, NULL);
    } else {
        signal(SIGPIPE, SIG_IGN);
        board = gtk_clipboard_get(GDK_SELECTION_CLIPBOARD);
        cancel_io = g_cancellable_new();
        incoming = g_data_input_stream_new(g_subprocess_get_stdout_pipe(child));
        outgoing = g_subprocess_get_stdin_pipe(child);
        read_next();
        ui_init();
        bridge_send("updateState", NULL);
        auth_init();
        gtk_main();
        quitting = TRUE;
        auth_cleanup();
        g_cancellable_cancel(cancel_io);
        stop_runtime();
        g_object_unref(incoming);
        g_object_unref(cancel_io);
    }
    g_object_unref(child);
    bundle_cleanup();
    return broken ? 1 : 0;
}
