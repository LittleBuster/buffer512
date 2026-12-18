#include "auth.h"
#include "ui.h"
#include <glib/gstdio.h>
#include <dlfcn.h>
#include <errno.h>
#include <string.h>

#define REPO "LittleBuster/buffer512"
#define ATTRIBUTE "repository", REPO, NULL

/* Resolve only the libsecret-1 ABI in use. The keyring is entirely optional. */
typedef struct _SecretSchema Schema;
static struct {
    Schema *(*schema_new)(const gchar *, int, ...);
    void (*schema_unref)(Schema *);
    void (*lookup)(const Schema *, GCancellable *, GAsyncReadyCallback, gpointer, ...);
    gchar *(*finish)(GAsyncResult *, GError **);
    void (*free_password)(gchar *);
    gboolean (*store)(const Schema *, const char *, const char *, const char *,
                      GCancellable *, GError **, ...);
    gboolean (*clear)(const Schema *, GCancellable *, GError **, ...);
} secrets;
static Schema *schema;
static char *marker, *pending;
static guint login_seq;
static GCancellable *lookup;

static void load_secret_service(void) {
    /* Keep the library loaded while async callbacks and GLib types can use it. */
    void *lib = dlopen("libsecret-1.so.0", RTLD_LOCAL | RTLD_NOW);
    if (!lib) return;
#define LOAD(field, symbol) do { secrets.field = dlsym(lib, symbol); if (!secrets.field) return; } while (0)
    LOAD(schema_new, "secret_schema_new");
    LOAD(schema_unref, "secret_schema_unref");
    LOAD(lookup, "secret_password_lookup");
    LOAD(finish, "secret_password_lookup_finish");
    LOAD(free_password, "secret_password_free");
    LOAD(store, "secret_password_store_sync");
    LOAD(clear, "secret_password_clear_sync");
#undef LOAD
    /* SECRET_SCHEMA_NONE, SECRET_SCHEMA_ATTRIBUTE_STRING */
    schema = secrets.schema_new("com.littlebuster.buffer512.github", 0, "repository", 0, NULL);
}

static gboolean valid(const char *s) {
    if (!s || !g_str_has_prefix(s, "github_pat_")) return FALSE;
    s += strlen("github_pat_");
    gsize n = strlen(s);
    if (n < 20 || n > 244) return FALSE;
    for (; *s; ++s) if (*s != '_' && !g_ascii_isalnum(*s)) return FALSE;
    return TRUE;
}

static void forget_pending(void) {
    login_seq = 0;
    if (pending) {
        volatile char *p = pending;
        while (*p) *p++ = 0;
        g_clear_pointer(&pending, g_free);
    }
    if (lookup) {
        g_cancellable_cancel(lookup);
        g_clear_object(&lookup);
    }
}

static void notify(const char *message) {
    GtkWidget *dialog = gtk_message_dialog_new(ui_window(), GTK_DIALOG_DESTROY_WITH_PARENT,
        GTK_MESSAGE_WARNING, GTK_BUTTONS_CLOSE, "%s", message);
    g_signal_connect_swapped(dialog, "response", G_CALLBACK(gtk_widget_destroy), dialog);
    gtk_widget_show(dialog);
}

static void on_lookup(GObject *source, GAsyncResult *result, gpointer data) {
    (void)source;
    GCancellable *request = data;
    gchar *token = secrets.finish(result, NULL);
    if (request == lookup && !g_cancellable_is_cancelled(request)) {
        g_clear_object(&lookup);
        if (valid(token)) bridge_send("updateLogin", token);
        else notify("Не удалось получить токен из связки ключей. Войди снова для проверки обновлений.");
    }
    if (token) secrets.free_password(token);
    g_object_unref(request);
}

void auth_init(void) {
    marker = g_build_filename(g_get_user_config_dir(), "clip512", "github-enabled", NULL);
    load_secret_service();
    if (schema && g_file_test(marker, G_FILE_TEST_IS_REGULAR)) {
        lookup = g_cancellable_new();
        secrets.lookup(schema, lookup, on_lookup, g_object_ref(lookup), ATTRIBUTE);
    }
}

static void forget_saved(void) {
    if (!g_file_test(marker, G_FILE_TEST_EXISTS)) return;
    gboolean removed = g_unlink(marker) == 0 || errno == ENOENT;
    GError *error = NULL;
    if (schema) secrets.clear(schema, NULL, &error, ATTRIBUTE);
    if (!schema || error || !removed)
        notify("Не удалось полностью удалить данные входа. Проверь связку ключей Ubuntu и при необходимости отзови токен в GitHub.");
    g_clear_error(&error);
}

void auth_reply(struct json_object *msg) {
    if (!login_seq || json_object_get_int64(json_object_object_get(msg, "seq")) != login_seq) return;
    struct json_object *update = json_object_object_get(msg, "update");
    const char *status = update ? json_object_get_string(json_object_object_get(update, "status")) : NULL;
    if (status && !strcmp(status, "checking")) return;
    if (status && (!strcmp(status, "current") || !strcmp(status, "available") || !strcmp(status, "empty"))) {
        if (!pending) {
            /* The user selected session-only access instead of a previous login. */
            forget_saved();
        } else {
            gchar *dir = g_path_get_dirname(marker);
            gboolean ok = g_mkdir_with_parents(dir, 0700) == 0;
            g_free(dir);
            if (ok) ok = secrets.store(schema, "default", "Буфер 512 · GitHub (" REPO ")",
                                        pending, NULL, NULL, ATTRIBUTE);
            /* Only the consent flag lives on disk, never the token. */
            if (ok && !g_file_set_contents(marker, "1\n", 2, NULL)) {
                secrets.clear(schema, NULL, NULL, ATTRIBUTE);
                ok = FALSE;
            }
            if (!ok) notify("Сохранить вход в связке ключей Ubuntu не удалось. Токен действует до закрытия приложения.");
        }
    }
    forget_pending();
}

void bridge_authorize(void) {
    GtkWidget *d = gtk_dialog_new_with_buttons("GitHub · Буфер 512", ui_window(),
        GTK_DIALOG_MODAL | GTK_DIALOG_DESTROY_WITH_PARENT, "Отмена", GTK_RESPONSE_CANCEL,
        "Войти", GTK_RESPONSE_OK, NULL);
    if (g_file_test(marker, G_FILE_TEST_EXISTS))
        gtk_dialog_add_button(GTK_DIALOG(d), "Удалить сохранённый вход", GTK_RESPONSE_REJECT);
    GtkWidget *box = gtk_dialog_get_content_area(GTK_DIALOG(d));
    gtk_container_set_border_width(GTK_CONTAINER(box), 18);
    gtk_box_set_spacing(GTK_BOX(box), 12);
    GtkWidget *info = gtk_label_new("Для проверки обновлений создай fine-grained токен GitHub.\n"
        "Выбери только " REPO " и доступ Contents — Read-only.\n"
        "Передача текста работает и без входа.");
    gtk_label_set_xalign(GTK_LABEL(info), 0);
    gtk_container_add(GTK_CONTAINER(box), info);
    GtkWidget *link = gtk_link_button_new_with_label("https://github.com/settings/personal-access-tokens/new",
                                                     "Создать токен на GitHub");
    gtk_widget_set_halign(link, GTK_ALIGN_START);
    gtk_container_add(GTK_CONTAINER(box), link);
    GtkWidget *entry = gtk_entry_new();
    gtk_entry_set_visibility(GTK_ENTRY(entry), FALSE);
    gtk_entry_set_input_purpose(GTK_ENTRY(entry), GTK_INPUT_PURPOSE_PASSWORD);
    gtk_entry_set_input_hints(GTK_ENTRY(entry), GTK_INPUT_HINT_NO_SPELLCHECK | GTK_INPUT_HINT_NO_EMOJI);
    gtk_entry_set_placeholder_text(GTK_ENTRY(entry), "github_pat_…");
    gtk_entry_set_activates_default(GTK_ENTRY(entry), TRUE);
    gtk_container_add(GTK_CONTAINER(box), entry);
    GtkWidget *remember = gtk_check_button_new_with_label(schema ? "Запомнить в связке ключей Ubuntu" :
        "Связка ключей недоступна. Вход только до закрытия приложения.");
    gtk_widget_set_sensitive(remember, schema != NULL);
    gtk_container_add(GTK_CONTAINER(box), remember);
    GtkWidget *error = gtk_label_new("Проверь формат токена. Он должен начинаться с github_pat_.");
    gtk_widget_set_no_show_all(error, TRUE);
    gtk_container_add(GTK_CONTAINER(box), error);
    gtk_dialog_set_default_response(GTK_DIALOG(d), GTK_RESPONSE_OK);
    gtk_widget_show_all(d);
    gtk_widget_grab_focus(entry);
    gint response;
    while ((response = gtk_dialog_run(GTK_DIALOG(d))) == GTK_RESPONSE_OK) {
        const char *token = gtk_entry_get_text(GTK_ENTRY(entry));
        if (!valid(token)) { gtk_widget_show(error); continue; }
        forget_pending();
        if (schema && gtk_toggle_button_get_active(GTK_TOGGLE_BUTTON(remember))) pending = g_strdup(token);
        login_seq = bridge_send("updateLogin", token);
        if (!login_seq) forget_pending();
        break;
    }
    gtk_entry_set_text(GTK_ENTRY(entry), "");
    gtk_widget_destroy(d);
    if (response == GTK_RESPONSE_REJECT) bridge_signout();
}

void bridge_signout(void) {
    forget_pending();
    bridge_send("updateLogout", NULL);
    forget_saved();
}

void auth_cleanup(void) {
    forget_pending();
    if (schema) secrets.schema_unref(schema);
    schema = NULL;
    g_clear_pointer(&marker, g_free);
}
