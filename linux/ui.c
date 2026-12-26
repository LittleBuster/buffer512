#include "ui.h"
#include <errno.h>
#include <fcntl.h>
#include <glib/gstdio.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

/* All GTK access, including asynchronous bridge replies, is on the main loop. */
static struct {
    GtkWidget *window, *tabs[2], *stack, *edit, *meta, *copy, *clear, *help, *mcp;
    GtkWidget *statusbar, *footer;
    GtkWidget *progress, *message, *count, *hint, *send, *receive, *cancel, *test, *reset;
    GtkWidget *dates, *limits[2][2], *metrics[4], *saved;
    GtkWidget *updates, *popover, *version, *update_msg, *login, *logout, *check, *release;
    GtkTextBuffer *buffer;
    gboolean testing, ready, busy, received, has_text, has_profile, seen_state, profile_saved;
    gint64 measured_at;
    guint command, polling, result_id, poll_timer, copied_timer, mcp_cancel;
    const char *action;
} ui;

/* MCP previews are independent of the text editor, even while retaining a folder. */
static struct {
    GtkWidget *panel, *directory, *choose, *status, *progress, *request, *preview;
    GtkWidget *listen, *inspect, *approve, *decline, *close, *listen_change, *apply_change;
    GtkWidget *heading, *notice, *folder, *summary, *prepare, *share, *probe, *actions;
    GtkWidget *options, *remember, *forget, *start_edits, *enable_edits, *mode, *git;
    GtkWidget *journal, *clear, *table, *empty, *index_button;
    GtkListStore *rows;
    struct json_object *events, *index_status;
    char *root, *saved_root;
    guint seq, review_ticks;
    gboolean polling, saved_review, saving;
} mcp;

static struct {
    GtkWidget *window, *phase, *percent, *bar, *processed, *skipped;
    GtkWidget *eta, *elapsed, *rate, *totals[4], *note;
} index_view;

GtkWindow *ui_window(void) { return ui.window ? GTK_WINDOW(ui.window) : NULL; }

static const char css[] =
    "#clip512 { background: #101317; color: #e9edf4; font: 14px Sans; }"
    "#clip512 label { color:#e9edf4; }"
    "#clip512 .brand { font-weight: bold; font-size: 20px; }"
    "#clip512 .panel { background: #191e24; border: 1px solid #303640; border-radius: 13px; }"
    "#clip512 label.muted, #clip512 button.flat label { color:#a1acb9; font-size:13px; }"
    "#clip512 label.value { font: bold 15px Monospace; }"
    "#clip512 label.title { font-size:16px; font-weight:bold; }"
    "#clip512 label.bad, #clip512 #cancel label, #clip512 button.bad label { color:#ffb1ab; }"
    "#clip512 label.good, #clip512 button.selected label { color:#83e5c1; }"
    "#clip512 label.live { color:#ffd793; background:#392c18; border-radius:7px; padding:7px 10px; }"
    "#clip512 button { background:#242b33; border:1px solid #3a434c; border-radius:8px;"
    "padding:7px 12px; box-shadow:none; text-shadow:none; min-height:20px; font-weight:600; }"
    "#clip512 button.flat { background: transparent; border-color: transparent; padding:6px; }"
    "#clip512 button.selected { background:#20332f; border-color:transparent; }"
    "#clip512 button:hover { background:#333d46; }"
    "#clip512 button:disabled { opacity:0.46; }"
    "#clip512 button.primary { background:#83e5c1; border-color:transparent; }"
    "#clip512 button.primary label { color:#092a21; }"
    "#clip512 button.primary:hover { background:#acf4d9; }"
    "#clip512 button.stop { background:#803834; border-color:#d97b76; }"
    "#clip512 button.stop label { color:#fff3ef; }"
    "#clip512 #code, #clip512 #code text { color:#ecf1f7; background:#12161a;"
    "font:14px Monospace; caret-color:#83e5c1; }"
    "#clip512 #code text selection { background:#336561; color:white; }"
    "#clip512 #code.change, #clip512 #code.change text { color:#ffd793; background:#32281d;"
    "font-weight:bold; }"
    "#clip512 treeview { background:#12161a; color:#e9edf4; font:13px Sans; }"
    "#clip512 treeview header button { background:#20262d; border:none; border-radius:0;"
    "padding:4px 8px; min-height:18px; }"
    "#clip512 treeview header button label { color:#a1acb9; font-size:12px; }"
    "#clip512 progressbar trough { background:#303842; min-height:4px; border:0; }"
    "#clip512 progressbar progress { background:#83e5c1; min-height:4px; border:0; }"
    "#clip512 progressbar.index trough, #clip512 progressbar.index progress { min-height:8px; border-radius:4px; }"
    "#clip512 progressbar.bad progress { background:#ffb1ab; }";

static void style(GtkWidget *w, const char *name, gboolean active) {
    GtkStyleContext *ctx = gtk_widget_get_style_context(w);
    if (active) gtk_style_context_add_class(ctx, name);
    else gtk_style_context_remove_class(ctx, name);
}

static GtkWidget *box(GtkOrientation orientation, gint gap, guint border) {
    GtkWidget *w = gtk_box_new(orientation, gap);
    gtk_container_set_border_width(GTK_CONTAINER(w), border);
    return w;
}

static GtkWidget *add(GtkWidget *parent, GtkWidget *child, gboolean expand) {
    gtk_box_pack_start(GTK_BOX(parent), child, expand, TRUE, 0);
    return child;
}

static GtkWidget *label(const char *text, const char *kind, gboolean wrap) {
    GtkWidget *w = gtk_label_new(text);
    gtk_label_set_xalign(GTK_LABEL(w), 0);
    if (kind) style(w, kind, TRUE);
    if (wrap) {
        gtk_label_set_line_wrap(GTK_LABEL(w), TRUE);
        gtk_label_set_line_wrap_mode(GTK_LABEL(w), PANGO_WRAP_WORD_CHAR);
        gtk_label_set_max_width_chars(GTK_LABEL(w), 52);
    }
    return w;
}

static void set(GtkWidget *w, const char *text) {
    if (g_strcmp0(gtk_label_get_text(GTK_LABEL(w)), text))
        gtk_label_set_text(GTK_LABEL(w), text);
}

static void clicked(GtkButton *button, gpointer data);

static GtkWidget *button(GtkWidget *parent, const char *id, const char *text, const char *kind) {
    GtkWidget *w = gtk_button_new_with_label(text);
    gtk_widget_set_name(w, id);
    if (kind) style(w, kind, TRUE);
    g_signal_connect(w, "clicked", G_CALLBACK(clicked), (gpointer)id);
    return add(parent, w, FALSE);
}

static void header_actions(gboolean enabled) {
    gtk_widget_set_sensitive(ui.help, enabled);
    gtk_widget_set_sensitive(ui.updates, enabled);
}

static void controls(void) {
    gboolean waiting = ui.command != 0, lock = ui.busy || waiting || mcp.panel || ui.mcp_cancel;
    gboolean enabled = ui.ready && !lock;
    gtk_text_view_set_editable(GTK_TEXT_VIEW(ui.edit), !lock);
    gtk_widget_set_sensitive(ui.clear, !lock && ui.has_text);
    gtk_widget_set_sensitive(ui.copy, enabled && ui.has_text);
    gtk_widget_set_sensitive(ui.send, enabled && ui.has_text);
    gtk_widget_set_sensitive(ui.receive, enabled);
    gtk_widget_set_sensitive(ui.test, enabled);
    gtk_widget_set_sensitive(ui.reset, enabled);
    gtk_widget_set_sensitive(ui.cancel, !waiting);
    gtk_widget_set_sensitive(ui.tabs[0], !lock || mcp.panel);
    gtk_widget_set_sensitive(ui.tabs[1], !lock || mcp.panel);
    if (mcp.panel) gtk_widget_set_sensitive(mcp.panel, ui.ready);
    header_actions(!lock || (mcp.panel && ui.ready && !mcp.seq && !mcp.polling && !mcp.review_ticks));
    gtk_widget_set_sensitive(ui.mcp, enabled || mcp.panel);
    gtk_widget_set_visible(ui.statusbar, !mcp.panel);
    gtk_widget_set_visible(ui.footer, !mcp.panel);
    gtk_widget_set_visible(ui.send, !ui.testing && !ui.busy);
    gtk_widget_set_visible(ui.receive, !ui.testing && !ui.busy);
    gtk_widget_set_visible(ui.test, ui.testing && !ui.busy);
    gtk_widget_set_visible(ui.reset, ui.has_profile);
    gtk_widget_set_visible(ui.cancel, ui.busy);
    gtk_widget_set_visible(ui.progress, ui.busy);
    set(ui.hint, ui.busy ? "До завершения обмена ничего не копируй." :
        ui.testing ? "Тест заменит содержимое обоих буферов обмена." :
        ui.received ? "Нажми «Копировать», чтобы забрать весь код." :
        "Вставь код и включи приём на другом компьютере.");
}

static char *editor_text(void) {
    GtkTextIter start, end;
    gtk_text_buffer_get_bounds(ui.buffer, &start, &end);
    return gtk_text_buffer_get_text(ui.buffer, &start, &end, TRUE);
}

static gboolean restore_copy(gpointer unused) {
    (void)unused;
    ui.copied_timer = 0;
    gtk_button_set_label(GTK_BUTTON(ui.copy), "Копировать");
    return G_SOURCE_REMOVE;
}

static void changed(GtkTextBuffer *buffer, gpointer unused) {
    (void)unused;
    g_autofree char *text = editor_text();
    ui.has_text = *text != '\0';
    ui.received = FALSE;
    g_autofree char *info = g_strdup_printf("%zu Б  ·  %d стр.", strlen(text),
        ui.has_text ? gtk_text_buffer_get_line_count(buffer) : 0);
    set(ui.meta, info);
    if (ui.copied_timer) {
        g_source_remove(ui.copied_timer);
        restore_copy(NULL);
    }
    controls();
}

static gboolean confirm(const char *question, const char *yes) {
    GtkWidget *dialog = gtk_message_dialog_new(ui_window(), GTK_DIALOG_MODAL,
        GTK_MESSAGE_QUESTION, GTK_BUTTONS_NONE, "%s", question);
    gtk_dialog_add_buttons(GTK_DIALOG(dialog), "Отмена", GTK_RESPONSE_CANCEL,
                           yes, GTK_RESPONSE_ACCEPT, NULL);
    gtk_dialog_set_default_response(GTK_DIALOG(dialog), GTK_RESPONSE_CANCEL);
    int response = gtk_dialog_run(GTK_DIALOG(dialog));
    gtk_widget_destroy(dialog);
    return response == GTK_RESPONSE_ACCEPT;
}

static void show_help(void) {
    GtkWidget *d = gtk_message_dialog_new(ui_window(), GTK_DIALOG_MODAL,
        GTK_MESSAGE_INFO, GTK_BUTTONS_CLOSE, "Как передать текст");
    gtk_message_dialog_format_secondary_text(GTK_MESSAGE_DIALOG(d), "%s",
        "1. Вставь разрешённый для передачи код до 256 КиБ без паролей и ключей.\n\n"
        "2. На втором компьютере нажми «Принимать», затем на первом — «Передать».\n\n"
        "3. Дождись завершения на обоих экранах, нажми «Копировать» на втором.\n\n"
        "Сохрани важное из буфера заранее. Приложение заменит его содержимое на обоих "
        "компьютерах. Для подтверждений буфер должен работать в обе стороны.");
    gtk_dialog_run(GTK_DIALOG(d));
    gtk_widget_destroy(d);
}

static void notify(const char *text, gboolean error, gboolean success) {
    set(ui.message, text);
    gtk_widget_set_tooltip_text(ui.message, text);
    style(ui.message, "bad", error);
    style(ui.message, "good", success);
}

static void issue(const char *action, const char *text) {
    ui.polling = 0; /* Ignore the response of any earlier state poll. */
    ui.action = action;
    ui.command = bridge_send(action, text);
    if (!ui.command) notify("Нет связи с приложением.", TRUE, FALSE);
    controls();
}

static void open_mcp(void);
static void mcp_click(GtkWidget *widget, const char *action);

static void clicked(GtkButton *button_widget, gpointer data) {
    const char *id = data;
    if (g_str_equal(id, "mcp")) {
        if (gtk_widget_is_sensitive(ui.mcp)) open_mcp();
    } else if (g_str_has_prefix(id, "mcp")) mcp_click(GTK_WIDGET(button_widget), id);
    else if (g_str_equal(id, "editorTab") || g_str_equal(id, "testTab")) {
        ui.testing = g_str_equal(id, "testTab");
        gtk_stack_set_visible_child_name(GTK_STACK(ui.stack), ui.testing ? "test" : "code");
        if (mcp.panel) gtk_widget_destroy(mcp.panel);
        style(ui.mcp, "selected", FALSE);
        style(ui.tabs[0], "selected", !ui.testing);
        style(ui.tabs[1], "selected", ui.testing);
        controls();
    } else if (g_str_equal(id, "help")) show_help();
    else if (g_str_equal(id, "updates")) gtk_popover_popup(GTK_POPOVER(ui.popover));
    else if (g_str_equal(id, "checkUpdates")) {
        if (bridge_send("updates", NULL)) {
            gtk_widget_set_sensitive(ui.check, FALSE);
            set(ui.update_msg, "Проверяем GitHub…");
        }
    }
    else if (g_str_equal(id, "authorize")) {
        gtk_popover_popdown(GTK_POPOVER(ui.popover));
        bridge_authorize();
        if (ui.window) gtk_popover_popup(GTK_POPOVER(ui.popover));
    } else if (g_str_equal(id, "signout")) bridge_signout();
    else if (g_str_equal(id, "release")) bridge_open_release();
    else if (g_str_equal(id, "clear")) {
        if (confirm("Очистить поле с кодом?", "Очистить")) {
            gtk_text_buffer_set_text(ui.buffer, "", 0);
            issue(id, NULL);
            gtk_widget_grab_focus(ui.edit);
        }
    } else if (g_str_equal(id, "send") || g_str_equal(id, "copy")) {
        g_autofree char *text = editor_text();
        if (strlen(text) > 262144) notify("За раз можно передать до 256 КиБ текста.", TRUE, FALSE);
        else issue(id, text);
    } else if (g_str_equal(id, "receive")) {
        if (!ui.has_text || confirm("Заменить код после успешного приёма?", "Принимать"))
            issue(id, NULL);
    } else if (g_str_equal(id, "reset")) {
        if (confirm("Сбросить параметры теста на этом компьютере?", "Сбросить"))
            issue(id, NULL);
    } else issue(id, NULL);
}

static gboolean poll(gpointer unused) {
    (void)unused;
    /* Even when MCP is the initial tab, load the transfer profile once. */
    if (mcp.panel && ui.seen_state) {
        /* During review check only for expiry. No clipboard access is requested. */
        if (!mcp.seq && (mcp.polling || (mcp.review_ticks && ++mcp.review_ticks >= 7)))
            mcp.seq = bridge_send("mcpState", NULL);
    } else if (!ui.mcp_cancel && !ui.command && !ui.polling) ui.polling = bridge_send("state", NULL);
    return G_SOURCE_CONTINUE;
}

typedef struct json_object Json;

static Json *get(Json *obj, const char *key) {
    Json *value = NULL;
    if (obj) json_object_object_get_ex(obj, key, &value);
    return value;
}

static const char *str(Json *obj, const char *key) {
    const char *v = json_object_get_string(get(obj, key));
    return v ? v : "";
}

static int number(Json *obj, const char *key) {
    return json_object_get_int(get(obj, key));
}

static void show_mcp(Json *state);

static void update_release(Json *data) {
    const char *status = str(data, "status"), *latest = str(data, "latest");
    gboolean active = json_object_get_boolean(get(data, "authorized"));
    gboolean available = g_str_equal(status, "available");
    gboolean checking = g_str_equal(status, "checking");
    g_autofree char *version = g_strdup_printf("Буфер 512 · %s", str(data, "current"));
    g_autofree char *caption = available ? g_strdup_printf("Доступна %s", latest) : NULL;
    set(ui.version, version);
    set(ui.update_msg, str(data, "message"));
    gtk_button_set_label(GTK_BUTTON(ui.updates), available ? caption : "Обновления");
    style(ui.updates, "selected", available);
    gtk_widget_set_visible(ui.release, available);
    gtk_widget_set_visible(ui.login, !active || g_str_equal(status, "unauthorized"));
    gtk_widget_set_visible(ui.logout, active);
    gtk_widget_set_visible(ui.check, active);
    gtk_widget_set_sensitive(ui.check, !checking);
    gtk_widget_set_sensitive(ui.login, !checking);
}

static void update_profile(Json *p, gboolean saved) {
    gint64 measured_at = json_object_get_int64(get(p, "measuredAt"));
    if (ui.seen_state && ui.measured_at == measured_at && ui.profile_saved == saved) return;
    ui.measured_at = measured_at;
    ui.profile_saved = saved;
    ui.has_profile = p != NULL;
    for (int i = 0; i < 2; i++) {
        Json *side = get(p, i ? "down" : "up");
        for (int j = 0; j < 2; j++) {
            gboolean minimum = j == 0 && json_object_get_boolean(get(side, "atLeast"));
            g_autofree char *value = g_strdup_printf("%s%d Б", minimum ? "≥ " : "",
                                                       number(side, j ? "packet" : "bytes"));
            set(ui.limits[i][j], p ? value : "—");
        }
    }
    int rate = number(p, "rate");
    g_autofree char *speed = rate >= 1024 ? g_strdup_printf("%.1f КиБ/с", rate / 1024.0)
                                          : g_strdup_printf("%d Б/с", rate);
    g_autofree char *rtt = g_strdup_printf("%d / %d мс", number(p, "rtt"), number(p, "p95"));
    g_autofree char *interval = g_strdup_printf("%d мс", number(p, "interval"));
    g_autofree char *retry = g_strdup_printf("%d мс", number(p, "retry"));
    set(ui.metrics[0], p ? speed : "—");
    set(ui.metrics[1], p ? rtt : "—");
    set(ui.metrics[2], p ? interval : "—");
    set(ui.metrics[3], p ? retry : "—");
    g_autoptr(GDateTime) time = p ? g_date_time_new_from_unix_local(measured_at / 1000) : NULL;
    g_autofree char *date = time ? g_date_time_format(time, "%d.%m.%Y %H:%M") : NULL;
    set(ui.dates, date ? date : "");
    set(ui.saved, !p ? "После теста настройки применятся автоматически." :
        saved ? "Настройки сохранены и применены." : "Настройки действуют до закрытия.");
    style(ui.saved, "bad", p && !saved);
    style(ui.saved, "good", p && saved);
}

void ui_reply(Json *msg) {
    if (!ui.window) return;
    if (get(msg, "update")) {
        update_release(get(msg, "update"));
        return;
    }
    guint seq = (guint)json_object_get_int64(get(msg, "seq"));
    if (seq && seq == ui.mcp_cancel) {
        ui.mcp_cancel = 0;
        controls();
        return;
    }
    if (seq && mcp.panel && seq == mcp.seq) {
        mcp.seq = 0;
        show_mcp(get(msg, "mcp"));
        return;
    }
    if (!seq || (seq != ui.command && seq != ui.polling)) return;
    const char *action = seq == ui.command ? ui.action : "state";
    if (seq == ui.command) ui.command = 0;
    else ui.polling = 0;

    const char *err = str(msg, "error");
    if (*err) {
        notify(err, TRUE, FALSE);
        controls();
        return;
    }
    const char *phase = str(msg, "phase");
    gboolean was_busy = ui.busy;
    ui.ready = !g_str_equal(str(msg, "backend"), "missing");
    ui.busy = g_str_equal(phase, "testing") || g_str_equal(phase, "sending") ||
              g_str_equal(phase, "receiving");
    /* An idle poll must not immediately erase a validation error. */
    if (!g_str_equal(action, "state") || ui.busy || was_busy || !ui.seen_state)
        notify(str(msg, "message"), g_str_equal(phase, "error"), g_str_equal(phase, "done"));
    int total = number(msg, "total");
    g_autofree char *count = g_strdup_printf("%d / %d", number(msg, "current"), total);
    set(ui.count, total ? count : "");
    if (ui.busy) {
        double progress = json_object_get_double(get(msg, "progress"));
        if (total || progress > 0) gtk_progress_bar_set_fraction(GTK_PROGRESS_BAR(ui.progress), progress);
        else gtk_progress_bar_pulse(GTK_PROGRESS_BAR(ui.progress));
    }
    update_profile(get(msg, "profile"), json_object_get_boolean(get(msg, "persisted")));
    ui.seen_state = TRUE;
    guint received = (guint)number(msg, "resultId");
    if (g_str_equal(action, "result")) {
        ui.result_id = received;
        gtk_text_buffer_set_text(ui.buffer, str(msg, "text"), -1);
        ui.received = TRUE;
    } else if (received > ui.result_id) issue("result", NULL);
    else if (g_str_equal(action, "copy")) {
        if (ui.copied_timer) g_source_remove(ui.copied_timer);
        gtk_button_set_label(GTK_BUTTON(ui.copy), "Скопировано");
        ui.copied_timer = g_timeout_add(2200, restore_copy, NULL);
    }
    controls();
}

static GtkWidget *scroll(GtkWidget *child, gboolean horizontal) {
    GtkWidget *w = gtk_scrolled_window_new(NULL, NULL);
    gtk_scrolled_window_set_policy(GTK_SCROLLED_WINDOW(w),
        horizontal ? GTK_POLICY_AUTOMATIC : GTK_POLICY_NEVER, GTK_POLICY_AUTOMATIC);
    gtk_container_add(GTK_CONTAINER(w), child);
    return w;
}

/* The sole Ubuntu preference is a local path. Never stat or open that project on restore. */
static gboolean valid_folder(const char *path) {
    if (!path || !g_path_is_absolute(path) || strlen(path) > 4096 ||
        !g_utf8_validate(path, -1, NULL)) return FALSE;
    for (const char *p = path; *p; p = g_utf8_next_char(p)) {
        gunichar c = g_utf8_get_char(p);
        if (g_unichar_iscntrl(c) || g_unichar_type(c) == G_UNICODE_FORMAT) return FALSE;
    }
    return TRUE;
}

static int folder_config(gboolean create) {
    g_autofree char *dir = g_build_filename(g_get_user_config_dir(), "clip512", NULL);
    if (create && g_mkdir_with_parents(dir, 0700) != 0) return -1;
    int fd = g_open(dir, O_RDONLY | O_CLOEXEC | O_DIRECTORY | O_NOFOLLOW, 0);
    if (fd < 0) return -1;
    struct stat st;
    if (fstat(fd, &st) || st.st_uid != geteuid() || (st.st_mode & 0022)) {
        close(fd);
        return -1;
    }
    return fd;
}

static char *load_folder(void) {
    int dir = folder_config(FALSE);
    if (dir < 0) return NULL;
    int fd = openat(dir, "mcp-folder", O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    close(dir);
    if (fd < 0) return NULL;
    struct stat st;
    char path[4097];
    ssize_t n = -1;
    if (!fstat(fd, &st) && S_ISREG(st.st_mode) && st.st_uid == geteuid() &&
        st.st_nlink == 1 && !(st.st_mode & 0077) && st.st_size > 0 && st.st_size <= 4096)
        n = read(fd, path, sizeof(path));
    close(fd);
    if (n <= 0 || n != st.st_size || memchr(path, 0, n)) return NULL;
    path[n] = 0;
    return valid_folder(path) ? g_strdup(path) : NULL;
}

static gboolean store_folder(const char *path) {
    if (path && !valid_folder(path)) return FALSE;
    int dir = folder_config(TRUE);
    if (dir < 0) return FALSE;
    gboolean ok = FALSE;
    if (path) {
        g_autofree char *tmp = g_uuid_string_random();
        int fd = openat(dir, tmp, O_WRONLY | O_CLOEXEC | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
        if (fd >= 0) {
            ssize_t n = write(fd, path, strlen(path));
            ok = !close(fd) && n == (ssize_t)strlen(path) && !renameat(dir, tmp, dir, "mcp-folder");
            if (!ok) unlinkat(dir, tmp, 0);
        }
    } else ok = !unlinkat(dir, "mcp-folder", 0) || errno == ENOENT;
    close(dir);
    return ok;
}

static void display_folder(void) {
    set(mcp.directory, mcp.root ? mcp.root : "Папка не выбрана");
    gtk_widget_set_tooltip_text(mcp.directory, mcp.root);
    gtk_toggle_button_set_active(GTK_TOGGLE_BUTTON(mcp.remember), mcp.root != NULL);
}

static GtkWidget *mcp_text(GtkWidget *parent, gint height, gboolean expand) {
    GtkWidget *w = gtk_text_view_new();
    gtk_widget_set_name(w, "code");
    GtkTextView *view = GTK_TEXT_VIEW(w);
    gtk_text_view_set_editable(view, FALSE);
    gtk_text_view_set_cursor_visible(view, FALSE);
    gtk_text_view_set_wrap_mode(view, GTK_WRAP_WORD_CHAR);
    gtk_text_view_set_left_margin(view, 12);
    gtk_text_view_set_right_margin(view, 12);
    gtk_text_view_set_top_margin(view, 8);
    gtk_text_view_set_bottom_margin(view, 8);
    GtkWidget *pane = add(parent, scroll(w, FALSE), expand);
    gtk_widget_set_size_request(pane, -1, height);
    return pane;
}

static void mcp_render(GtkWidget *pane, const char *text) {
    GtkTextView *view = GTK_TEXT_VIEW(gtk_bin_get_child(GTK_BIN(pane)));
    GtkTextBuffer *buffer = gtk_text_view_get_buffer(view);
    if (!*text && !gtk_text_buffer_get_char_count(buffer)) return;
    gtk_text_buffer_set_text(buffer, text, -1);
    GtkTextIter start;
    gtk_text_buffer_get_start_iter(buffer, &start);
    gtk_text_buffer_place_cursor(buffer, &start);
    gtk_text_view_scroll_to_mark(view, gtk_text_buffer_get_insert(buffer), 0, TRUE, 0, 0);
}

enum { LOG_START, LOG_ACTION, LOG_DURATION, LOG_STATUS, LOG_COLOR, LOG_COLS };

static void journal_panel(GtkWidget *parent) {
    mcp.journal = add(parent, box(GTK_ORIENTATION_VERTICAL, 5, 0), TRUE);
    GtkWidget *head = add(mcp.journal, box(GTK_ORIENTATION_HORIZONTAL, 8, 0), FALSE);
    add(head, label("Журнал MCP", "title", FALSE), TRUE);
    mcp.clear = button(head, "mcpClearLog", "Очистить", "flat");
    mcp.empty = add(mcp.journal, label("Здесь появятся операции на Ubuntu.", "muted", TRUE), TRUE);
    gtk_label_set_xalign(GTK_LABEL(mcp.empty), 0.5f);
    mcp.rows = gtk_list_store_new(LOG_COLS, G_TYPE_STRING, G_TYPE_STRING, G_TYPE_STRING,
                                  G_TYPE_STRING, G_TYPE_STRING);
    GtkTreeView *view = GTK_TREE_VIEW(gtk_tree_view_new_with_model(GTK_TREE_MODEL(mcp.rows)));
    g_object_unref(mcp.rows); /* Owned by the view. */
    gtk_tree_view_set_enable_search(view, FALSE);
    gtk_tree_view_set_headers_clickable(view, FALSE);
    gtk_tree_selection_set_mode(gtk_tree_view_get_selection(view), GTK_SELECTION_NONE);
    const char *titles[] = {"Начало", "Действие", "Длительность", "Результат"};
    const int widths[] = {96, 140, 136, 120};
    for (int i = 0; i < LOG_COLOR; i++) {
        GtkCellRenderer *cell = gtk_cell_renderer_text_new();
        g_object_set(cell, "ellipsize", PANGO_ELLIPSIZE_END, "xpad", 8u, "ypad", 5u, NULL);
        GtkTreeViewColumn *column = gtk_tree_view_column_new_with_attributes(
            titles[i], cell, "text", i, NULL);
        if (i == LOG_STATUS) gtk_tree_view_column_add_attribute(column, cell, "foreground", LOG_COLOR);
        gtk_tree_view_column_set_sizing(column, GTK_TREE_VIEW_COLUMN_FIXED);
        gtk_tree_view_column_set_fixed_width(column, widths[i]);
        gtk_tree_view_column_set_expand(column, i == LOG_ACTION);
        gtk_tree_view_append_column(view, column);
    }
    gtk_tree_view_set_fixed_height_mode(view, TRUE);
    mcp.table = add(mcp.journal, scroll(GTK_WIDGET(view), FALSE), TRUE);
    gtk_widget_set_size_request(mcp.table, -1, 76);
}

enum { JOURNAL_LIMIT = 100 };
typedef struct { Json *event; gint64 start; int index; } JournalEntry;

static int event_count(Json *events) {
    return json_object_is_type(events, json_type_array) ?
        MIN(json_object_array_length(events), JOURNAL_LIMIT) : 0;
}

static int newest_first(const void *left, const void *right) {
    const JournalEntry *a = left, *b = right;
    if (a->start != b->start) return a->start > b->start ? -1 : 1;
    /* The bridge appends events. A later append wins an equal millisecond. */
    return b->index - a->index;
}

/* Preserve the scroll offset on polls, renames and running → done transitions. */
static void journal_update(Json *events) {
    if (!json_object_is_type(events, json_type_array)) return;
    int count = event_count(events), previous = event_count(mcp.events);
    JournalEntry order[JOURNAL_LIMIT];
    for (int i = 0; i < count; i++) {
        Json *event = json_object_array_get_idx(events, i);
        order[i] = (JournalEntry){event, json_object_get_int64(get(event, "start")), i};
    }
    qsort(order, count, sizeof(*order), newest_first);
    gboolean new_head = count && (!previous || g_strcmp0(str(order[0].event, "id"),
        str(json_object_array_get_idx(mcp.events, 0), "id")));
    Json *sorted = json_object_new_array();
    GtkTreeIter iter;
    GtkTreeModel *model = GTK_TREE_MODEL(mcp.rows);
    while (gtk_tree_model_iter_nth_child(model, &iter, NULL, count))
        gtk_list_store_remove(mcp.rows, &iter);
    for (int i = 0; i < count; i++) {
        Json *event = order[i].event;
        json_object_array_add(sorted, json_object_get(event));
        const char *status = str(event, "status");
        gboolean running = g_str_equal(status, "running");
        gboolean same = i < previous && json_object_equal(event, json_object_array_get_idx(mcp.events, i));
        if (same && !running) continue;
        if (!gtk_tree_model_iter_nth_child(model, &iter, NULL, i))
            gtk_list_store_append(mcp.rows, &iter);
        gint64 start = order[i].start;
        gint64 end = running ? g_get_real_time() / 1000 : json_object_get_int64(get(event, "end"));
        gint64 ms = MAX(end-start, 0);
        g_autofree char *duration = ms < 1000 ? g_strdup_printf("%" G_GINT64_FORMAT " мс", ms) :
            ms < 60000 ? g_strdup_printf("%.2f с", ms / 1000.0) :
            g_strdup_printf("%" G_GINT64_FORMAT " мин %02d с", ms / 60000, (int)(ms / 1000 % 60));
        if (same) {
            gtk_list_store_set(mcp.rows, &iter, LOG_DURATION, duration, -1);
            continue;
        }
        g_autoptr(GDateTime) time = g_date_time_new_from_unix_local(start / 1000);
        g_autofree char *clock = time ? g_date_time_format(time, "%H:%M:%S") : NULL;
        gboolean ok = g_str_equal(status, "done"), error = g_str_equal(status, "error");
        gtk_list_store_set(mcp.rows, &iter, LOG_START, clock ? clock : "—",
            LOG_ACTION, str(event, "action"), LOG_DURATION, duration,
            LOG_STATUS, running ? "В работе" : ok ? "Готово" : error ? "Ошибка" : "Отменено",
            LOG_COLOR, ok ? "#83e5c1" : error ? "#ffb1ab" : running ? "#d6e9ff" : "#a1acb9", -1);
    }
    if (new_head) {
        GtkAdjustment *scroll = gtk_scrolled_window_get_vadjustment(GTK_SCROLLED_WINDOW(mcp.table));
        gtk_adjustment_set_value(scroll, gtk_adjustment_get_lower(scroll));
    }
    if (mcp.events) json_object_put(mcp.events);
    mcp.events = sorted;
}

/* Mode selection stays local until the user presses the consent button. */
typedef struct {
    const char *id, *title, *action, *git_action, *notice;
} SessionMode;

static const SessionMode session_modes[] = {
    {"edits", "Только правки", "mcpEnableEdits", "mcpEnableEditsGit",
     "Codex сможет создавать, менять, переносить и удалять файлы без новых подтверждений. "
     "Копии файлов перед изменением и удалением сохранятся в .buffer512-trash. "
     "Сессия без ограничения по времени."},
    {"index", "Только индекс", "mcpEnableIndex", "mcpEnableIndexGit",
     "Ubuntu локально проиндексирует код C/C++. По запросу Codex фрагменты кода и сведения о проекте "
     "передаются через буфер без новых подтверждений. Изменять файлы нельзя. "
     "Сессия без ограничения по времени."},
    {"both", "Индекс и правки", "mcpEnableBoth", "mcpEnableBothGit",
     "Ubuntu локально проиндексирует код C/C++. Без новых подтверждений Codex сможет запрашивать "
     "фрагменты кода и сведения о проекте через буфер, создавать, менять и удалять файлы. "
     "Копии файлов в .buffer512-trash. Сессия без ограничения по времени."}
};

static const SessionMode *selected_mode(void) {
    int index = gtk_combo_box_get_active(GTK_COMBO_BOX(mcp.mode));
    return index >= 0 && (guint)index < G_N_ELEMENTS(session_modes) ? &session_modes[index] : NULL;
}

static const char *permission_action(void) {
    const SessionMode *mode = selected_mode();
    if (!mode) return NULL;
    return gtk_toggle_button_get_active(GTK_TOGGLE_BUTTON(mcp.git)) ? mode->git_action : mode->action;
}

static char *permission_notice(void) {
    const SessionMode *mode = selected_mode();
    if (!mode) return g_strdup("Выбери режим доступа к папке.");
    if (!gtk_toggle_button_get_active(GTK_TOGGLE_BUTTON(mcp.git))) return g_strdup(mode->notice);
    const char *git = g_str_equal(mode->id, "index")
        ? "Git · только статус, ветки, история и diff."
        : "Git · история, diff, коммиты, слияние, push и удаление веток на Ubuntu и origin.";
    return g_strconcat(mode->notice, "\n", git, NULL);
}

static void mode_changed(GtkWidget *widget, gpointer unused) {
    (void)unused;
    if ((widget != mcp.mode && widget != mcp.git) || !gtk_widget_get_visible(mcp.mode)) return;
    g_autofree char *details = permission_notice();
    set(mcp.notice, details);
}

static char *index_duration(int seconds) {
    if (seconds >= 3600) return g_strdup_printf("%d ч %02d мин", seconds / 3600, seconds / 60 % 60);
    if (seconds >= 60) return g_strdup_printf("%d мин %02d с", seconds / 60, seconds % 60);
    return g_strdup_printf("%d с", seconds);
}

/* The window is a view of the existing MCP poll. It never requests work or changes consent. */
static void render_index(void) {
    Json *status = mcp.index_status;
    const char *phase = str(status, "phase");
    gboolean counting = g_str_equal(phase, "counting"), indexing = g_str_equal(phase, "indexing");
    gboolean finalizing = g_str_equal(phase, "finalizing"), ready = g_str_equal(phase, "ready");
    gboolean error = g_str_equal(phase, "error");
    int processed = number(status, "processed"), total = number(status, "total");
    gboolean measured = indexing && total > 0 && processed < total;
    g_autofree char *percent = measured ? g_strdup_printf("%d %%", (int)(100LL * processed / total)) : NULL;
    const char *summary = ready ? "Индекс готов" : error ? "Ошибка индексации" :
        finalizing ? "Индекс · завершение" : counting ? "Индекс · подсчёт" :
        indexing ? "Индекс · обработка" : "Индекс · запуск";
    g_autofree char *title = measured ? g_strdup_printf("Индекс · %s  ↗", percent) : g_strconcat(summary, "  ↗", NULL);
    if (g_strcmp0(gtk_button_get_label(GTK_BUTTON(mcp.index_button)), title))
        gtk_button_set_label(GTK_BUTTON(mcp.index_button), title);
    style(mcp.index_button, "selected", !error);
    style(mcp.index_button, "bad", error);
    if (!index_view.window) return;

    set(index_view.phase, ready ? "Индекс готов" : error ? "Ошибка индексации" :
        finalizing ? "Сохраняю индекс…" : counting ? "Считаю файлы…" :
        indexing ? "Обрабатываю файлы…" : "Подготовка…");
    style(index_view.phase, "good", ready);
    style(index_view.phase, "bad", error);
    set(index_view.percent, ready ? "100 %" : measured ? percent : "");
    style(index_view.bar, "bad", error);
    GtkProgressBar *bar = GTK_PROGRESS_BAR(index_view.bar);
    if (ready) gtk_progress_bar_set_fraction(bar, 1);
    else if (error || measured)
        gtk_progress_bar_set_fraction(bar, total > 0 ? MIN(1., (double)processed / total) : 0);
    else gtk_progress_bar_pulse(bar);

    g_autofree char *count = counting ? g_strdup_printf("Найдено файлов %d", processed) :
        get(status, "total") ? g_strdup_printf("Обработано %d из %d", processed, total)
                             : g_strdup_printf("Обработано %d", processed);
    g_autofree char *skipped = g_strdup_printf("Пропущено %d", number(status, "skipped"));
    set(index_view.processed, status ? count : "Обработано —");
    set(index_view.skipped, status ? skipped : "Пропущено —");
    g_autofree char *elapsed = index_duration(number(status, "elapsed"));
    g_autofree char *eta = index_duration(number(status, "eta"));
    double rate = json_object_get_double(get(status, "rate"));
    g_autofree char *speed = g_strdup_printf("%.*f", rate < 1 ? 2 : 1, rate);
    set(index_view.elapsed, get(status, "elapsed") ? elapsed : "—");
    set(index_view.eta, ready ? "0 с" : error ? "—" : finalizing ? "Завершение" :
        !get(status, "eta") ? "Оцениваю…" : number(status, "eta") ? eta : "< 1 с");
    set(index_view.rate, rate > 0 ? speed : "—");
    static const char *keys[] = {"files", "functions", "structs", "macros"};
    for (guint i = 0; i < G_N_ELEMENTS(keys); i++)
        set(index_view.totals[i], get(status, keys[i]) ? str(status, keys[i]) : "—");
    set(index_view.note, ready ? "Поиск по индексу доступен в сессии MCP." :
        error ? "Не удалось построить индекс. Проверь папку проекта и перезапусти сессию." :
        get(status, "files") ? "Показаны итоги предыдущей индексации. Можно закрыть окно." :
        "Можно закрыть это окно. Индексация продолжится.");
}

static GtkWidget *index_metric(GtkWidget *row, const char *caption) {
    GtkWidget *column = add(row, box(GTK_ORIENTATION_VERTICAL, 6, 0), TRUE);
    add(column, label(caption, "muted", FALSE), FALSE);
    return add(column, label("—", "value", FALSE), FALSE);
}

static void open_index_window(void) {
    if (index_view.window) {
        gtk_window_present(GTK_WINDOW(index_view.window));
        return;
    }
    GtkWidget *window = index_view.window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
    gtk_widget_set_name(window, "clip512");
    gtk_window_set_title(GTK_WINDOW(window), "Индекс проекта · Буфер 512");
    gtk_window_set_transient_for(GTK_WINDOW(window), ui_window());
    gtk_window_set_destroy_with_parent(GTK_WINDOW(window), TRUE);
    gtk_window_set_position(GTK_WINDOW(window), GTK_WIN_POS_CENTER_ON_PARENT);
    gtk_window_set_default_size(GTK_WINDOW(window), 548, -1);
    g_signal_connect(window, "destroy", G_CALLBACK(gtk_widget_destroyed), &index_view.window);
    GtkWidget *body = box(GTK_ORIENTATION_VERTICAL, 16, 18);
    gtk_container_add(GTK_CONTAINER(window), body);
    GtkWidget *header = add(body, box(GTK_ORIENTATION_VERTICAL, 5, 0), FALSE);
    add(header, label("Индекс C/C++", "brand", FALSE), FALSE);
    GtkWidget *path = add(header, label(mcp.root, "muted", FALSE), FALSE);
    gtk_label_set_ellipsize(GTK_LABEL(path), PANGO_ELLIPSIZE_MIDDLE);
    gtk_widget_set_tooltip_text(path, mcp.root);
    GtkWidget *panel = add(body, box(GTK_ORIENTATION_VERTICAL, 13, 16), FALSE);
    style(panel, "panel", TRUE);
    GtkWidget *stage = add(panel, box(GTK_ORIENTATION_HORIZONTAL, 12, 0), FALSE);
    index_view.phase = add(stage, label("", "title", FALSE), TRUE);
    index_view.percent = add(stage, label("", "value", FALSE), FALSE);
    style(index_view.percent, "good", TRUE);
    index_view.bar = add(panel, gtk_progress_bar_new(), FALSE);
    style(index_view.bar, "index", TRUE);
    GtkWidget *counts = add(panel, box(GTK_ORIENTATION_HORIZONTAL, 12, 0), FALSE);
    index_view.processed = add(counts, label("", NULL, FALSE), TRUE);
    index_view.skipped = add(counts, label("", "muted", FALSE), FALSE);
    add(panel, gtk_separator_new(GTK_ORIENTATION_HORIZONTAL), FALSE);
    GtkWidget *times = add(panel, box(GTK_ORIENTATION_HORIZONTAL, 12, 0), FALSE);
    gtk_box_set_homogeneous(GTK_BOX(times), TRUE);
    index_view.eta = index_metric(times, "Осталось ≈");
    style(index_view.eta, "good", TRUE);
    index_view.elapsed = index_metric(times, "Прошло");
    index_view.rate = index_metric(times, "Файлов в секунду");
    add(panel, gtk_separator_new(GTK_ORIENTATION_HORIZONTAL), FALSE);
    GtkWidget *totals = add(panel, box(GTK_ORIENTATION_HORIZONTAL, 12, 0), FALSE);
    gtk_box_set_homogeneous(GTK_BOX(totals), TRUE);
    static const char *titles[] = {"Файлы", "Функции", "Структуры", "Макросы"};
    for (guint i = 0; i < G_N_ELEMENTS(titles); i++) index_view.totals[i] = index_metric(totals, titles[i]);
    GtkWidget *footer = add(body, box(GTK_ORIENTATION_HORIZONTAL, 12, 0), FALSE);
    index_view.note = add(footer, label("", "muted", TRUE), TRUE);
    GtkWidget *close = add(footer, gtk_button_new_with_label("Закрыть"), FALSE);
    g_signal_connect_swapped(close, "clicked", G_CALLBACK(gtk_widget_destroy), window);
    render_index();
    gtk_widget_show_all(window);
}

static void clear_index_window(void) {
    if (index_view.window) gtk_widget_destroy(index_view.window);
    if (mcp.index_status) json_object_put(mcp.index_status);
    mcp.index_status = NULL;
}

static void show_mcp(Json *state) {
    journal_update(get(state, "log"));
    const char *phase = state ? str(state, "phase") : "idle";
    gboolean request = g_str_equal(phase, "request"), preview = g_str_equal(phase, "preview");
    gboolean review = g_str_equal(phase, "review"), probing = g_str_equal(phase, "probing");
    gboolean change = g_str_equal(phase, "reviewChange");
    gboolean pairing = g_str_equal(phase, "pairing"), editing = g_str_equal(phase, "editing");
    gboolean confirm_edits = g_str_equal(phase, "confirmEdits");
    gboolean inviting = g_str_equal(phase, "inviting"), displaying = preview || review || change;
    gboolean error = g_str_equal(phase, "error"), done = g_str_equal(phase, "done");
    gboolean ready = g_str_equal(phase, "idle") || error || done;
    header_actions(ready && ui.ready);
    gboolean has_index = editing && (g_str_equal(str(state, "mode"), "index") ||
                                     g_str_equal(str(state, "mode"), "both"));
    gtk_widget_set_visible(mcp.index_button, has_index);
    if (has_index) {
        if (mcp.index_status) json_object_put(mcp.index_status);
        mcp.index_status = json_object_get(get(state, "indexStatus"));
        render_index();
    } else clear_index_window();
    gboolean retain = review && json_object_get_boolean(get(state, "saved"));
    gboolean still_reviewing = mcp.review_ticks &&
        ((request && gtk_widget_get_visible(mcp.inspect)) ||
         (preview && gtk_widget_get_visible(mcp.approve)) ||
         (change && gtk_widget_get_visible(mcp.apply_change)) ||
         (confirm_edits && gtk_widget_get_visible(mcp.enable_edits)) ||
         (review && retain == mcp.saved_review && gtk_widget_get_visible(mcp.share)));
    mcp.review_ticks = request || displaying || confirm_edits ? 1 : 0;
    if (still_reviewing) return; /* Keep keyboard focus, selection and scroll position. */
    mcp.saved_review = retain;
    gboolean save_failed = FALSE;
    if (mcp.saving && mcp.root && (editing || (done && json_object_get_boolean(get(state, "saved"))))) {
        mcp.saving = FALSE;
        save_failed = !store_folder(mcp.root);
        if (!save_failed) {
            g_free(mcp.saved_root);
            mcp.saved_root = g_strdup(mcp.root);
        }
    }
    if (ready) mcp.saving = FALSE;
    mcp.polling = probing || inviting || pairing || editing || g_str_equal(phase, "waiting") ||
                  g_str_equal(phase, "loading") || g_str_equal(phase, "sending");
    gboolean reconnecting = editing && json_object_get_boolean(get(state, "reconnecting"));
    set(mcp.heading, reconnecting ? "Восстановление связи MCP" :
        editing ? "●  Сессия MCP активна" : pairing ? "Подключение к Mac" :
        confirm_edits ? "Выбери доступ к папке и сверь код" :
        change ? "Проверь правку на Ubuntu" : review ? "Проверь снимок проекта" :
        probing ? "Проверка связи с Mac" : "Исходники проекта");
    style(mcp.heading, "live", editing && !reconnecting);
    g_autofree char *live_notice = NULL;
    const char *notice = "Во время обмена ничего не копируй на обоих компьютерах.";
    if (ready)
        notice = "«Сессия MCP» откроет доступ к индексу C/C++ или правкам. "
                 "«Сессия проекта» отправит снимок после проверки. Обмен заменит содержимое буфера.";
    else if (pairing)
        notice = "Доступ откроется только после сверки кода и твоего разрешения. "
                 "Пока идёт обмен, ничего не копируй.";
    else if (confirm_edits) {
        /* Preselect once for a new invitation. Polls preserve the user's choice. */
        gtk_combo_box_set_active_id(GTK_COMBO_BOX(mcp.mode), "both");
        gtk_toggle_button_set_active(GTK_TOGGLE_BUTTON(mcp.git), TRUE);
        live_notice = permission_notice();
        notice = live_notice;
    } else if (editing) {
        const char *mode = str(state, "mode");
        const char *title = "Доступ";
        for (guint i = 0; i < G_N_ELEMENTS(session_modes); i++) {
            if (g_str_equal(mode, session_modes[i].id)) {
                title = session_modes[i].title;
                break;
            }
        }
        const char *git = !json_object_get_boolean(get(state, "git")) ? "" :
            g_str_equal(mode, "index") ? " + Git (чтение)" : " + Git (push и удаление веток)";
        live_notice = g_strdup_printf("%s%s · без ограничения по времени. "
            "Сессия завершится, если сменить вкладку или закрыть приложение.", title, git);
        notice = live_notice;
    } else if (change)
        notice = "Проверь путь и содержимое. Кнопка «Применить» запишет правку на диск Ubuntu. "
                 "На Mac уйдёт только статус операции.";
    else if (retain)
        notice = "После подтверждения весь показанный снимок заменит предыдущий на Mac. "
                 "MCP хранит его зашифрованным до удаления через close_project. "
                 "Поиск на Mac без автосинхронизации. Ubuntu запомнит только путь. Проверь код и пути на секреты.";
    else if (review)
        notice = "Снимок останется в памяти на Mac до закрытия проекта или завершения процесса MCP. "
                 "Поиск работает на Mac без автосинхронизации. Проверь пути и текст на наличие секретов.";
    else if (probing)
        notice = "Проверка использует буфер обмена без передачи кода и имён файлов.";
    else if (request || preview)
        notice = "Перед отправкой ответа на Mac проверь, что в нём нет секретов.";
    set(mcp.notice, notice);
    style(mcp.notice, "muted", !review && !change && !confirm_edits && !editing);
    const char *status = state && !g_str_equal(phase, "idle") ? str(state, "message") :
        mcp.root ? "Выбери сессию, разовый запрос или правку." : "Выбери папку проекта.";
    set(mcp.status, save_failed ? "Не удалось запомнить путь на Ubuntu." : status);
    style(mcp.status, "good", done && !save_failed);
    style(mcp.status, "bad", error || save_failed);
    /* During confirmation the scrollable code pane includes the unabridged path. */
    gtk_widget_set_visible(mcp.folder, !probing && !confirm_edits);
    gtk_widget_set_visible(mcp.choose, ready);
    gtk_widget_set_sensitive(mcp.choose, ready);
    gtk_widget_set_visible(mcp.start_edits, ready);
    gtk_widget_set_sensitive(mcp.start_edits, ready && mcp.root);
    gtk_widget_set_visible(mcp.options, ready);
    gtk_widget_set_sensitive(mcp.options, ready);
    gtk_widget_set_sensitive(mcp.remember, ready && mcp.root);
    gtk_widget_set_visible(mcp.forget, ready && mcp.saved_root);
    gtk_widget_set_visible(mcp.probe, ready);
    gtk_widget_set_sensitive(mcp.probe, ready);
    gtk_widget_set_sensitive(mcp.actions, TRUE);
    gtk_widget_set_visible(mcp.prepare, ready);
    gtk_widget_set_sensitive(mcp.prepare, ready && mcp.root);
    gtk_widget_set_visible(mcp.listen, ready);
    gtk_widget_set_sensitive(mcp.listen, ready && mcp.root);
    gtk_widget_set_visible(mcp.listen_change, ready);
    gtk_widget_set_sensitive(mcp.listen_change, ready && mcp.root);
    gtk_widget_set_visible(mcp.inspect, request);
    gtk_widget_set_sensitive(mcp.inspect, request);
    gtk_widget_set_visible(mcp.decline, request || preview || change);
    gtk_widget_set_sensitive(mcp.decline, request || preview || change);
    gtk_widget_set_visible(mcp.apply_change, change);
    gtk_widget_set_sensitive(mcp.apply_change, change && mcp.root &&
        *str(state, "request") && *str(state, "preview"));
    gtk_widget_set_visible(mcp.mode, confirm_edits);
    gtk_widget_set_visible(mcp.git, confirm_edits);
    gtk_widget_set_visible(mcp.enable_edits, confirm_edits);
    gtk_widget_set_sensitive(mcp.enable_edits, confirm_edits && mcp.root &&
        *str(state, "request") && *str(state, "message"));
    gtk_widget_set_visible(mcp.approve, preview);
    gtk_widget_set_sensitive(mcp.approve, preview);
    gtk_widget_set_visible(mcp.share, review);
    gtk_widget_set_sensitive(mcp.share, review && mcp.root && *str(state, "preview"));
    gtk_widget_set_visible(mcp.close, !ready);
    gtk_widget_set_sensitive(mcp.close, !ready);
    const char *cancel = editing ? "Завершить сессию" : "Отменить";
    if (g_strcmp0(gtk_button_get_label(GTK_BUTTON(mcp.close)), cancel))
        gtk_button_set_label(GTK_BUTTON(mcp.close), cancel);
    style(mcp.close, "flat", !editing);
    style(mcp.close, "stop", editing);
    gboolean has_log = event_count(mcp.events) > 0;
    gtk_widget_set_visible(mcp.journal, !displaying && !request && !confirm_edits);
    gtk_widget_set_visible(mcp.table, has_log);
    gtk_widget_set_visible(mcp.empty, !has_log);
    gtk_widget_set_sensitive(mcp.clear, ready && has_log);
    gtk_widget_set_visible(mcp.progress, mcp.polling && !editing);
    if (mcp.polling && !editing) {
        double progress = json_object_get_double(get(state, "progress"));
        if (progress > 0) gtk_progress_bar_set_fraction(GTK_PROGRESS_BAR(mcp.progress), progress);
        else gtk_progress_bar_pulse(GTK_PROGRESS_BAR(mcp.progress));
    }
    set(mcp.summary, review ? str(state, "request") : "");
    gtk_widget_set_visible(mcp.summary, review);
    style(gtk_bin_get_child(GTK_BIN(mcp.request)), "change", change || confirm_edits);
    gtk_widget_set_visible(mcp.request, request || preview || change || confirm_edits);
    g_autofree char *details = confirm_edits && mcp.root
        ? g_strdup_printf("%s\nПапка · %s", str(state, "request"), mcp.root) : NULL;
    mcp_render(mcp.request, details ? details : request || preview || change ? str(state, "request") : "");
    gtk_widget_set_visible(mcp.preview, displaying);
    mcp_render(mcp.preview, displaying ? str(state, "preview") : "");
    if (preview || change) gtk_widget_grab_focus(mcp.decline);
    if (review || confirm_edits) gtk_widget_grab_focus(mcp.close);
}

static void mcp_folder_chosen(GtkDialog *chooser, gint response, gpointer unused) {
    (void)unused;
    if (mcp.panel && response == GTK_RESPONSE_ACCEPT) {
        g_autofree char *path = gtk_file_chooser_get_filename(GTK_FILE_CHOOSER(chooser));
        g_clear_pointer(&mcp.root, g_free);
        if (valid_folder(path)) mcp.root = g_steal_pointer(&path);
        display_folder();
        show_mcp(NULL);
        if (!mcp.root) set(mcp.status, "Выбери локальную папку с путём в UTF-8.");
    }
    gtk_widget_destroy(GTK_WIDGET(chooser));
}

static void mcp_click(GtkWidget *widget, const char *action) {
    if (!mcp.panel || !gtk_widget_is_sensitive(widget) || !gtk_widget_get_visible(widget)) return;
    if (widget == mcp.index_button) {
        open_index_window();
        return;
    }
    if (widget == mcp.forget) {
        if (!store_folder(NULL)) {
            set(mcp.status, "Не удалось удалить сохранённый путь на Ubuntu.");
            style(mcp.status, "bad", TRUE);
            return;
        }
        if (!g_strcmp0(mcp.root, mcp.saved_root)) {
            g_clear_pointer(&mcp.root, g_free);
            display_folder();
        }
        g_clear_pointer(&mcp.saved_root, g_free);
        show_mcp(NULL);
        set(mcp.status, "Путь удалён на Ubuntu. Чтобы удалить снимок на Mac, вызови close_project.");
        return;
    }
    if (widget == mcp.choose) {
        GtkWidget *chooser = gtk_file_chooser_dialog_new("Выбери папку проекта", ui_window(),
            GTK_FILE_CHOOSER_ACTION_SELECT_FOLDER, "Отмена", GTK_RESPONSE_CANCEL,
            "Выбрать", GTK_RESPONSE_ACCEPT, NULL);
        gtk_window_set_modal(GTK_WINDOW(chooser), TRUE);
        gtk_window_set_destroy_with_parent(GTK_WINDOW(chooser), TRUE);
        gtk_file_chooser_set_create_folders(GTK_FILE_CHOOSER(chooser), FALSE);
        gtk_file_chooser_set_local_only(GTK_FILE_CHOOSER(chooser), TRUE);
        g_signal_connect(chooser, "response", G_CALLBACK(mcp_folder_chosen), NULL);
        gtk_widget_show(chooser);
        return;
    }
    if (!mcp.root && widget != mcp.probe && widget != mcp.clear && widget != mcp.close) return;
    if (widget == mcp.enable_edits) {
        action = permission_action();
        if (!action) return;
    }
    mcp.review_ticks = 0;
    if (widget == mcp.prepare && gtk_toggle_button_get_active(GTK_TOGGLE_BUTTON(mcp.remember)))
        action = "mcpPrepareSaved";
    mcp.saving = (widget == mcp.share && mcp.saved_review) ||
        (widget == mcp.enable_edits && gtk_toggle_button_get_active(GTK_TOGGLE_BUTTON(mcp.remember)));
    gboolean uses_root = widget == mcp.listen || widget == mcp.prepare ||
        widget == mcp.listen_change || widget == mcp.start_edits;
    mcp.seq = bridge_send(action, uses_root ? mcp.root : NULL);
    header_actions(FALSE);
    gtk_widget_set_sensitive(mcp.choose, FALSE);
    gtk_widget_set_sensitive(mcp.start_edits, FALSE);
    gtk_widget_set_sensitive(mcp.options, FALSE);
    gtk_widget_set_sensitive(mcp.probe, FALSE);
    gtk_widget_set_sensitive(mcp.actions, FALSE);
    gtk_widget_set_sensitive(mcp.clear, FALSE);
    if (widget == mcp.close) gtk_widget_set_sensitive(mcp.close, FALSE);
    set(mcp.status, mcp.seq ? "Выполняю…" : "Нет связи с приложением.");
}

static void mcp_closed(GtkWidget *widget, gpointer unused) {
    (void)widget;
    (void)unused;
    /* A pending receive or preview must never update a reopened tab. */
    if (ui.window) ui.mcp_cancel = bridge_send("mcpCancel", NULL);
    clear_index_window();
    g_free(mcp.root);
    g_free(mcp.saved_root);
    if (mcp.events) json_object_put(mcp.events);
    memset(&mcp, 0, sizeof(mcp));
    if (ui.window) controls();
}

static void open_mcp(void) {
    if (mcp.panel) return;
    ui.polling = 0;
    GtkWidget *body = mcp.panel = box(GTK_ORIENTATION_VERTICAL, 7, 12);
    gtk_stack_add_named(GTK_STACK(ui.stack), body, "mcp");
    g_signal_connect(body, "destroy", G_CALLBACK(mcp_closed), NULL);
    style(ui.tabs[0], "selected", FALSE);
    style(ui.tabs[1], "selected", FALSE);
    style(ui.mcp, "selected", TRUE);
    GtkWidget *header = add(body, box(GTK_ORIENTATION_HORIZONTAL, 8, 0), FALSE);
    mcp.heading = add(header, label("", "title", FALSE), TRUE);
    mcp.index_button = button(header, "mcpIndex", "Индекс  ↗", "selected");
    gtk_widget_set_tooltip_text(mcp.index_button, "Открыть окно индексации проекта");
    mcp.probe = button(header, "mcpProbe", "Проверить связь", "flat");
    gtk_widget_set_tooltip_text(mcp.probe, "Проверить обмен с Mac без передачи кода");
    mcp.notice = add(body, label("", "muted", TRUE), FALSE);
    gtk_label_set_max_width_chars(GTK_LABEL(mcp.notice), 68);
    mcp.folder = add(body, box(GTK_ORIENTATION_HORIZONTAL, 8, 0), FALSE);
    mcp.directory = add(mcp.folder, label("Папка не выбрана", NULL, FALSE), TRUE);
    gtk_label_set_ellipsize(GTK_LABEL(mcp.directory), PANGO_ELLIPSIZE_MIDDLE);
    gtk_label_set_max_width_chars(GTK_LABEL(mcp.directory), 36);
    mcp.choose = button(mcp.folder, "mcpChoose", "Выбрать папку", NULL);
    mcp.start_edits = button(mcp.folder, "mcpStartEdits", "Сессия MCP", NULL);
    gtk_widget_set_tooltip_text(mcp.start_edits, "Сверь код с Mac и разреши доступ к индексу C/C++, "
        "правкам или обоим режимам без ограничения по времени. "
        "Сессия завершится, если сменить вкладку или закрыть приложение.");
    mcp.options = add(body, box(GTK_ORIENTATION_HORIZONTAL, 8, 0), FALSE);
    mcp.remember = add(mcp.options, gtk_check_button_new_with_label("Запомнить проект"), FALSE);
    gtk_widget_set_tooltip_text(mcp.remember, "После разрешения Ubuntu запомнит путь к папке. "
        "Права после перезапуска не сохраняются. При передаче снимка Mac сохранит его "
        "в зашифрованном виде до удаления через close_project.");
    add(mcp.options, label("", NULL, FALSE), TRUE);
    mcp.forget = button(mcp.options, "mcpForget", "Забыть папку", "flat");
    gtk_widget_set_tooltip_text(mcp.forget, "Удалить путь на Ubuntu. Снимок на Mac останется доступен.");
    mcp.summary = add(body, label("", "good", TRUE), FALSE);
    mcp.request = mcp_text(body, 74, FALSE);
    mcp.preview = mcp_text(body, 108, TRUE);
    mcp.progress = add(body, gtk_progress_bar_new(), FALSE);
    mcp.status = add(body, label("", NULL, TRUE), FALSE);
    GtkWidget *footer = add(body, box(GTK_ORIENTATION_HORIZONTAL, 8, 0), FALSE);
    mcp.close = button(footer, "mcpCancel", "Отменить", "flat");
    mcp.actions = add(footer, box(GTK_ORIENTATION_HORIZONTAL, 8, 0), TRUE);
    mcp.inspect = button(mcp.actions, "mcpPreview", "Показать результат", "primary");
    mcp.share = button(mcp.actions, "mcpShare", "Поделиться снимком", "primary");
    mcp.apply_change = button(mcp.actions, "mcpApplyChange", "Применить", NULL);
    gtk_widget_set_can_default(mcp.apply_change, FALSE);
    gtk_widget_set_receives_default(mcp.apply_change, FALSE);
    add(mcp.actions, label("", NULL, FALSE), TRUE);
    mcp.mode = add(mcp.actions, gtk_combo_box_text_new(), FALSE);
    gtk_widget_set_name(mcp.mode, "mcpSessionMode");
    gtk_widget_set_tooltip_text(mcp.mode, "Выбери доступ для этой сессии MCP");
    for (guint i = 0; i < G_N_ELEMENTS(session_modes); i++)
        gtk_combo_box_text_append(GTK_COMBO_BOX_TEXT(mcp.mode), session_modes[i].id, session_modes[i].title);
    mcp.git = add(mcp.actions, gtk_check_button_new_with_label("Git"), FALSE);
    gtk_widget_set_name(mcp.git, "mcpGit");
    gtk_widget_set_tooltip_text(mcp.git, "«Только индекс» разрешает просмотр статуса, веток, истории и diff. "
        "При доступе к правкам также разрешены коммиты, слияние, push и удаление веток на Ubuntu и origin по SSH.");
    g_signal_connect(mcp.mode, "changed", G_CALLBACK(mode_changed), NULL);
    g_signal_connect(mcp.git, "toggled", G_CALLBACK(mode_changed), NULL);
    mcp.enable_edits = button(mcp.actions, "mcpEnableEdits", "Разрешить", NULL);
    gtk_widget_set_can_default(mcp.enable_edits, FALSE);
    gtk_widget_set_receives_default(mcp.enable_edits, FALSE);
    mcp.decline = button(mcp.actions, "mcpDecline", "Отклонить", NULL);
    mcp.approve = button(mcp.actions, "mcpApprove", "Отправить на Mac", "primary");
    mcp.listen = button(mcp.actions, "mcpListen", "Принять запрос", NULL);
    mcp.listen_change = button(mcp.actions, "mcpListenChange", "Принять правку", NULL);
    gtk_widget_set_tooltip_text(mcp.listen_change, "Принять одну правку для просмотра перед записью на диск");
    mcp.prepare = button(mcp.actions, "mcpPrepare", "Сессия проекта", "primary");
    journal_panel(body);
    mcp.saved_root = load_folder();
    mcp.root = g_strdup(mcp.saved_root);
    display_folder();
    controls();
    gtk_widget_show_all(body);
    show_mcp(NULL);
    gtk_stack_set_visible_child_name(GTK_STACK(ui.stack), "mcp");
    mcp.seq = bridge_send("mcpState", NULL);
}

static GtkWidget *editor_panel(void) {
    GtkWidget *panel = box(GTK_ORIENTATION_VERTICAL, 0, 0);
    GtkWidget *bar = add(panel, box(GTK_ORIENTATION_HORIZONTAL, 12, 10), FALSE);
    add(bar, label("Код", "title", FALSE), FALSE);
    ui.meta = add(bar, label("", "muted", FALSE), TRUE);
    ui.clear = button(bar, "clear", "Очистить", "flat");
    ui.copy = button(bar, "copy", "Копировать", "flat");
    ui.edit = gtk_text_view_new();
    gtk_widget_set_name(ui.edit, "code");
    GtkTextView *view = GTK_TEXT_VIEW(ui.edit);
    gtk_text_view_set_monospace(view, TRUE);
    gtk_text_view_set_left_margin(view, 18);
    gtk_text_view_set_right_margin(view, 18);
    gtk_text_view_set_top_margin(view, 14);
    gtk_text_view_set_bottom_margin(view, 14);
    gtk_text_view_set_pixels_below_lines(view, 4);
    ui.buffer = gtk_text_view_get_buffer(view);
    g_signal_connect(ui.buffer, "changed", G_CALLBACK(changed), NULL);
    add(panel, scroll(ui.edit, TRUE), TRUE);
    return panel;
}

static GtkWidget *test_panel(void) {
    GtkWidget *panel = box(GTK_ORIENTATION_VERTICAL, 14, 18);
    GtkWidget *bar = add(panel, box(GTK_ORIENTATION_HORIZONTAL, 8, 0), FALSE);
    add(bar, label("Проверка синхронизации", "title", FALSE), TRUE);
    ui.dates = add(bar, label("", "muted", FALSE), FALSE);
    add(panel, label("Открой «Тест буфера» на обоих компьютерах. На Mac нажми «Ждать тест», "
                     "затем здесь — «Начать тест». Код в редакторе останется на месте.", NULL, TRUE), FALSE);
    GtkGrid *grid = GTK_GRID(add(panel, gtk_grid_new(), FALSE));
    gtk_grid_set_column_homogeneous(grid, TRUE);
    gtk_grid_set_row_spacing(grid, 12);
    const char *titles[] = {"Направление", "Максимум за тест", "Лимит пакета"};
    for (int j = 0; j < 3; j++)
        gtk_grid_attach(grid, label(titles[j], "muted", FALSE), j, 0, 1, 1);
    for (int i = 0; i < 2; i++) {
        gtk_grid_attach(grid, label(i ? "Mac → Ubuntu" : "Ubuntu → Mac", NULL, FALSE), 0, i+1, 1, 1);
        for (int j = 0; j < 2; j++) {
            ui.limits[i][j] = label("—", "value", FALSE);
            gtk_grid_attach(grid, ui.limits[i][j], j+1, i+1, 1, 1);
        }
    }
    add(panel, label("Знак ≥ означает, что фактический предел может быть выше.", "muted", TRUE), FALSE);
    add(panel, gtk_separator_new(GTK_ORIENTATION_HORIZONTAL), FALSE);
    GtkWidget *stats = add(panel, box(GTK_ORIENTATION_HORIZONTAL, 12, 0), FALSE);
    gtk_box_set_homogeneous(GTK_BOX(stats), TRUE);
    const char *metrics[] = {"Ubuntu → Mac", "RTT · медиана / p95", "Мин. интервал", "Повтор без ответа"};
    for (int j = 0; j < 4; j++) {
        GtkWidget *col = add(stats, box(GTK_ORIENTATION_VERTICAL, 6, 0), TRUE);
        add(col, label(metrics[j], "muted", TRUE), FALSE);
        ui.metrics[j] = add(col, label("—", "value", FALSE), FALSE);
    }
    style(ui.metrics[2], "good", TRUE);
    add(panel, label("RTT — время до подтверждения пакета. Минимальный интервал уже включает "
                     "ожидание ответа.", "muted", TRUE), FALSE);
    GtkWidget *bottom = add(panel, box(GTK_ORIENTATION_HORIZONTAL, 8, 0), FALSE);
    ui.saved = add(bottom, label("", "muted", TRUE), TRUE);
    ui.reset = button(bottom, "reset", "Сбросить настройки", "flat");
    return scroll(panel, FALSE);
}

static void updates_popover(void) {
    ui.popover = gtk_popover_new(ui.updates);
    GtkWidget *body = box(GTK_ORIENTATION_VERTICAL, 12, 14);
    gtk_widget_set_size_request(body, 340, -1);
    gtk_container_add(GTK_CONTAINER(ui.popover), body);
    ui.version = add(body, label("Буфер 512", "title", FALSE), FALSE);
    gtk_widget_set_name(ui.version, "version");
    ui.update_msg = add(body, label("Для проверки приватных выпусков войди в GitHub.", NULL, TRUE), FALSE);
    ui.release = button(body, "release", "Открыть выпуск на GitHub", "primary");
    ui.check = button(body, "checkUpdates", "Проверить обновления", NULL);
    ui.login = button(body, "authorize", "Авторизоваться в GitHub", NULL);
    ui.logout = button(body, "signout", "Выйти", "flat");
    gtk_widget_show_all(body);
    gtk_widget_hide(ui.check);
    gtk_widget_hide(ui.logout);
    gtk_widget_hide(ui.release);
}

static void closed(GtkWidget *window, gpointer unused) {
    (void)window;
    (void)unused;
    ui.window = NULL;
    if (ui.poll_timer) g_source_remove(ui.poll_timer);
    if (ui.copied_timer) g_source_remove(ui.copied_timer);
    bridge_quit();
}

void ui_init(void) {
    g_object_set(gtk_settings_get_default(), "gtk-application-prefer-dark-theme", TRUE, NULL);
    GtkCssProvider *provider = gtk_css_provider_new();
    gtk_css_provider_load_from_data(provider, css, -1, NULL);
    gtk_style_context_add_provider_for_screen(gdk_screen_get_default(), GTK_STYLE_PROVIDER(provider),
                                              GTK_STYLE_PROVIDER_PRIORITY_APPLICATION);
    g_object_unref(provider);

    ui.window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
    gtk_widget_set_name(ui.window, "clip512");
    gtk_window_set_title(ui_window(), "Буфер 512");
    gtk_window_set_default_size(ui_window(), 930, 660);
    gtk_widget_set_size_request(ui.window, 740, 500);
    gtk_window_set_position(ui_window(), GTK_WIN_POS_CENTER);
    g_signal_connect(ui.window, "destroy", G_CALLBACK(closed), NULL);
    GdkPixbuf *icon = bridge_icon();
    if (icon) gtk_window_set_icon(ui_window(), icon);
    GtkWidget *root = box(GTK_ORIENTATION_VERTICAL, 16, 18);
    gtk_container_add(GTK_CONTAINER(ui.window), root);

    GtkWidget *header = add(root, box(GTK_ORIENTATION_HORIZONTAL, 8, 0), FALSE);
    if (icon) {
        GdkPixbuf *small = gdk_pixbuf_scale_simple(icon, 38, 38, GDK_INTERP_BILINEAR);
        add(header, gtk_image_new_from_pixbuf(small), FALSE);
        g_object_unref(small);
    }
    add(header, label("Буфер", "brand", FALSE), FALSE);
    style(add(header, label("512", "brand", FALSE), FALSE), "good", TRUE);
    ui.mcp = button(header, "mcp", "MCP", NULL);
    gtk_widget_set_margin_start(ui.mcp, 10);
    gtk_widget_set_tooltip_text(ui.mcp, "Индекс C/C++, правки, снимок проекта и проверка связи с Mac");
    ui.tabs[0] = button(header, "editorTab", "Код", NULL);
    ui.tabs[1] = button(header, "testTab", "Тест буфера", NULL);
    add(header, label("", NULL, FALSE), TRUE);
    ui.updates = button(header, "updates", "Обновления", "flat");
    ui.help = button(header, "help", "Как передать", "flat");
    updates_popover();

    GtkWidget *panel = add(root, box(GTK_ORIENTATION_VERTICAL, 0, 0), TRUE);
    style(panel, "panel", TRUE);
    ui.stack = add(panel, gtk_stack_new(), TRUE);
    gtk_stack_add_named(GTK_STACK(ui.stack), editor_panel(), "code");
    gtk_stack_add_named(GTK_STACK(ui.stack), test_panel(), "test");
    ui.progress = add(panel, gtk_progress_bar_new(), FALSE);
    GtkWidget *status = ui.statusbar = add(panel, box(GTK_ORIENTATION_HORIZONTAL, 12, 14), FALSE);
    ui.message = add(status, label("Запуск…", NULL, TRUE), TRUE);
    gtk_widget_set_name(ui.message, "message");
    ui.count = add(status, label("", "muted", FALSE), FALSE);

    GtkWidget *footer = ui.footer = add(root, box(GTK_ORIENTATION_HORIZONTAL, 10, 0), FALSE);
    ui.hint = add(footer, label("", "muted", TRUE), TRUE);
    ui.cancel = button(footer, "cancel", "Остановить", NULL);
    ui.test = button(footer, "test", "Начать тест", "primary");
    ui.receive = button(footer, "receive", "Принимать", NULL);
    ui.send = button(footer, "send", "Передать", "primary");
    gtk_widget_set_size_request(ui.send, 130, 42);
    gtk_widget_set_size_request(ui.receive, 130, 42);
    gtk_widget_set_size_request(ui.test, 150, 42);
    gtk_widget_set_size_request(ui.cancel, 150, 42);

    gtk_widget_show_all(root);
    changed(ui.buffer, NULL);
    open_mcp();
    gtk_widget_show(ui.window);
    gtk_widget_grab_focus(ui.mcp);
    poll(NULL);
    ui.poll_timer = g_timeout_add(350, poll, NULL);
}
