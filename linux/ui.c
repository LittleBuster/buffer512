#include "ui.h"
#include <string.h>

/* All GTK access, including asynchronous bridge replies, is on the main loop. */
static struct {
    GtkWidget *window, *tabs[2], *stack, *edit, *meta, *copy, *clear, *help, *mcp;
    GtkWidget *progress, *message, *count, *hint, *send, *receive, *cancel, *test, *reset;
    GtkWidget *dates, *limits[2][2], *metrics[4], *saved;
    GtkWidget *updates, *popover, *version, *update_msg, *login, *logout, *check, *release;
    GtkTextBuffer *buffer;
    gboolean testing, ready, busy, received, has_text, has_profile, seen_state, profile_saved;
    gint64 measured_at;
    guint command, polling, result_id, poll_timer, copied_timer, mcp_cancel;
    const char *action;
} ui;

/* A single explicit request. Never share state or a text buffer with the editor. */
static struct {
    GtkWidget *dialog, *directory, *choose, *status, *progress, *request, *preview;
    GtkWidget *listen, *inspect, *approve, *decline, *close;
    char *root;
    guint seq, review_ticks;
    gboolean polling;
} mcp;

GtkWindow *ui_window(void) { return ui.window ? GTK_WINDOW(ui.window) : NULL; }

static const char css[] =
    "#clip512 { background: #101317; color: #e9edf4; font: 14px Sans; }"
    "#clip512 label { color:#e9edf4; }"
    "#clip512 .brand { font-weight: bold; font-size: 20px; }"
    "#clip512 .panel { background: #191e24; border: 1px solid #303640; border-radius: 13px; }"
    "#clip512 label.muted, #clip512 button.flat label { color:#a1acb9; font-size:13px; }"
    "#clip512 label.value { font: bold 15px Monospace; }"
    "#clip512 label.title { font-size:16px; font-weight:bold; }"
    "#clip512 label.bad, #clip512 #cancel label { color:#ffb1ab; }"
    "#clip512 label.good, #clip512 button.selected label { color:#83e5c1; }"
    "#clip512 button { background:#242b33; border:1px solid #3a434c; border-radius:8px;"
    "padding:7px 12px; box-shadow:none; text-shadow:none; min-height:20px; font-weight:600; }"
    "#clip512 button.flat { background: transparent; border-color: transparent; padding:6px; }"
    "#clip512 button.selected { background:#20332f; border-color:transparent; }"
    "#clip512 button:hover { background:#333d46; }"
    "#clip512 button:disabled { opacity:0.46; }"
    "#clip512 button.primary { background:#83e5c1; border-color:transparent; }"
    "#clip512 button.primary label { color:#092a21; }"
    "#clip512 button.primary:hover { background:#acf4d9; }"
    "#clip512 #code, #clip512 #code text { color:#ecf1f7; background:#12161a;"
    "font:14px Monospace; caret-color:#83e5c1; }"
    "#clip512 #code text selection { background:#336561; color:white; }"
    "#clip512 progressbar trough { background:#303842; min-height:4px; border:0; }"
    "#clip512 progressbar progress { background:#83e5c1; min-height:4px; border:0; }";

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

static void controls(void) {
    gboolean waiting = ui.command != 0, lock = ui.busy || waiting || mcp.dialog || ui.mcp_cancel;
    gboolean enabled = ui.ready && !lock;
    gtk_text_view_set_editable(GTK_TEXT_VIEW(ui.edit), !lock);
    gtk_widget_set_sensitive(ui.clear, !lock && ui.has_text);
    gtk_widget_set_sensitive(ui.copy, enabled && ui.has_text);
    gtk_widget_set_sensitive(ui.send, enabled && ui.has_text);
    gtk_widget_set_sensitive(ui.receive, enabled);
    gtk_widget_set_sensitive(ui.test, enabled);
    gtk_widget_set_sensitive(ui.reset, enabled);
    gtk_widget_set_sensitive(ui.cancel, !waiting);
    gtk_widget_set_sensitive(ui.tabs[0], !lock);
    gtk_widget_set_sensitive(ui.tabs[1], !lock);
    gtk_widget_set_sensitive(ui.help, !lock);
    gtk_widget_set_sensitive(ui.updates, !lock);
    gtk_widget_set_sensitive(ui.mcp, enabled);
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
    if (g_str_equal(id, "mcp")) open_mcp();
    else if (g_str_has_prefix(id, "mcp")) mcp_click(GTK_WIDGET(button_widget), id);
    else if (g_str_equal(id, "editorTab") || g_str_equal(id, "testTab")) {
        ui.testing = g_str_equal(id, "testTab");
        gtk_stack_set_visible_child_name(GTK_STACK(ui.stack), ui.testing ? "test" : "code");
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
    if (mcp.dialog) {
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
    if (seq && mcp.dialog && seq == mcp.seq) {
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
    gtk_text_buffer_set_text(buffer, text, -1);
    GtkTextIter start;
    gtk_text_buffer_get_start_iter(buffer, &start);
    gtk_text_buffer_place_cursor(buffer, &start);
    gtk_text_view_scroll_to_mark(view, gtk_text_buffer_get_insert(buffer), 0, TRUE, 0, 0);
}

static void show_mcp(Json *state) {
    const char *phase = state ? str(state, "phase") : "idle";
    gboolean request = g_str_equal(phase, "request"), preview = g_str_equal(phase, "preview");
    gboolean error = g_str_equal(phase, "error"), done = g_str_equal(phase, "done");
    gboolean ready = g_str_equal(phase, "idle") || error || done;
    gboolean still_reviewing = mcp.review_ticks &&
        ((request && gtk_widget_get_visible(mcp.inspect)) ||
         (preview && gtk_widget_get_visible(mcp.approve)));
    mcp.review_ticks = request || preview ? 1 : 0;
    if (still_reviewing) return; /* Keep keyboard focus, selection and scroll position. */
    mcp.polling = g_str_equal(phase, "waiting") || g_str_equal(phase, "loading") ||
                  g_str_equal(phase, "sending");
    set(mcp.status, state ? str(state, "message") : "Выбери папку проекта для поиска и чтения.");
    style(mcp.status, "good", done);
    style(mcp.status, "bad", error);
    gtk_widget_set_sensitive(mcp.choose, ready);
    gtk_widget_set_visible(mcp.listen, ready);
    gtk_widget_set_sensitive(mcp.listen, ready && mcp.root);
    gtk_widget_set_visible(mcp.inspect, request);
    gtk_widget_set_sensitive(mcp.inspect, request);
    gtk_widget_set_visible(mcp.decline, request || preview);
    gtk_widget_set_sensitive(mcp.decline, request || preview);
    gtk_widget_set_visible(mcp.approve, preview);
    gtk_widget_set_sensitive(mcp.approve, preview);
    gtk_button_set_label(GTK_BUTTON(mcp.close), ready ? "Закрыть" : "Отменить");
    gtk_widget_set_visible(mcp.progress, mcp.polling);
    if (mcp.polling) {
        double progress = json_object_get_double(get(state, "progress"));
        if (progress > 0) gtk_progress_bar_set_fraction(GTK_PROGRESS_BAR(mcp.progress), progress);
        else gtk_progress_bar_pulse(GTK_PROGRESS_BAR(mcp.progress));
    }
    mcp_render(mcp.request, *str(state, "request") ? str(state, "request") :
        "Здесь появится один запрос с Mac. Сначала проверь его параметры, затем реши, "
        "какие данные можно передать.");
    gboolean was_previewing = gtk_widget_get_visible(mcp.preview);
    gtk_widget_set_visible(mcp.preview, preview);
    if (was_previewing && !preview && gtk_widget_get_visible(mcp.dialog)) {
        gint width;
        gtk_window_get_size(GTK_WINDOW(mcp.dialog), &width, NULL);
        gtk_window_resize(GTK_WINDOW(mcp.dialog), width, 1);
    }
    mcp_render(mcp.preview, preview ? str(state, "preview") : "");
    if (preview) gtk_widget_grab_focus(mcp.decline);
}

static void mcp_folder_chosen(GtkDialog *chooser, gint response, gpointer unused) {
    (void)unused;
    if (mcp.dialog && response == GTK_RESPONSE_ACCEPT) {
        g_autofree char *path = gtk_file_chooser_get_filename(GTK_FILE_CHOOSER(chooser));
        g_clear_pointer(&mcp.root, g_free);
        if (path && g_path_is_absolute(path) && g_utf8_validate(path, -1, NULL)) {
            mcp.root = g_steal_pointer(&path);
        }
        set(mcp.directory, mcp.root ? mcp.root : "Папка не выбрана");
        gtk_widget_set_tooltip_text(mcp.directory, mcp.root);
        show_mcp(NULL);
        set(mcp.status, mcp.root ? "Нажми «Принять запрос» и вызови инструмент в Codex." :
                                  "Выбери локальную папку с путём в UTF-8.");
    }
    gtk_widget_destroy(GTK_WIDGET(chooser));
}

static void mcp_click(GtkWidget *widget, const char *action) {
    if (!mcp.dialog || !gtk_widget_is_sensitive(widget)) return;
    if (widget == mcp.close) {
        gtk_widget_destroy(mcp.dialog);
        return;
    }
    if (!gtk_widget_get_visible(widget)) return;
    if (widget == mcp.choose) {
        GtkWidget *chooser = gtk_file_chooser_dialog_new("Выбери папку проекта", GTK_WINDOW(mcp.dialog),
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
    if (!mcp.root) return;
    mcp.review_ticks = 0;
    mcp.seq = bridge_send(action, widget == mcp.listen ? mcp.root : NULL);
    gtk_widget_set_sensitive(mcp.choose, FALSE);
    gtk_widget_set_sensitive(mcp.listen, FALSE);
    gtk_widget_set_sensitive(mcp.inspect, FALSE);
    gtk_widget_set_sensitive(mcp.approve, FALSE);
    gtk_widget_set_sensitive(mcp.decline, FALSE);
    set(mcp.status, mcp.seq ? "Выполняю…" : "Нет связи с приложением.");
}

static void mcp_closed(GtkWidget *widget, gpointer unused) {
    (void)widget;
    (void)unused;
    /* A pending receive or preview must never update a newly opened window. */
    ui.mcp_cancel = bridge_send("mcpCancel", NULL);
    g_free(mcp.root);
    memset(&mcp, 0, sizeof(mcp));
    if (ui.window) controls();
}

static void open_mcp(void) {
    if (mcp.dialog || !gtk_widget_is_sensitive(ui.mcp)) return;
    ui.polling = 0;
    mcp.dialog = gtk_dialog_new();
    gtk_widget_set_name(mcp.dialog, "clip512");
    GtkWindow *window = GTK_WINDOW(mcp.dialog);
    gtk_window_set_title(window, "Буфер 512 · MCP");
    gtk_window_set_transient_for(window, ui_window());
    gtk_window_set_destroy_with_parent(window, TRUE);
    gtk_window_set_modal(window, TRUE);
    gtk_window_set_default_size(window, 660, -1);
    g_signal_connect_swapped(window, "response", G_CALLBACK(gtk_widget_destroy), window);
    g_signal_connect(window, "destroy", G_CALLBACK(mcp_closed), NULL);
    GtkWidget *area = gtk_dialog_get_content_area(GTK_DIALOG(window));
    GtkWidget *body = add(area, box(GTK_ORIENTATION_VERTICAL, 10, 14), TRUE);
    add(body, label("Исходники проекта", "title", FALSE), FALSE);
    add(body, label("Обмен заменит содержимое буфера. Перед отправкой на Mac проверь, "
        "что в результате нет секретов.", "muted", TRUE), FALSE);
    GtkWidget *folder = add(body, box(GTK_ORIENTATION_HORIZONTAL, 8, 0), FALSE);
    mcp.directory = add(folder, label("Папка не выбрана", NULL, FALSE), TRUE);
    gtk_label_set_ellipsize(GTK_LABEL(mcp.directory), PANGO_ELLIPSIZE_MIDDLE);
    gtk_label_set_max_width_chars(GTK_LABEL(mcp.directory), 36);
    mcp.choose = button(folder, "mcpChoose", "Выбрать папку", NULL);
    mcp.request = mcp_text(body, 74, FALSE);
    mcp.preview = mcp_text(body, 150, TRUE);
    mcp.progress = add(body, gtk_progress_bar_new(), FALSE);
    mcp.status = add(body, label("", NULL, TRUE), FALSE);
    GtkWidget *actions = add(body, box(GTK_ORIENTATION_HORIZONTAL, 8, 0), FALSE);
    mcp.close = button(actions, "mcpClose", "Закрыть", "flat");
    mcp.inspect = button(actions, "mcpPreview", "Показать результат", "primary");
    add(actions, label("", NULL, FALSE), TRUE);
    mcp.decline = button(actions, "mcpDecline", "Отклонить", NULL);
    mcp.approve = button(actions, "mcpApprove", "Отправить на Mac", "primary");
    mcp.listen = button(actions, "mcpListen", "Принять запрос", "primary");
    controls();
    gtk_widget_show_all(body);
    show_mcp(NULL);
    gtk_widget_show(mcp.dialog);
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
    ui.tabs[0] = button(header, "editorTab", "Код", "selected");
    gtk_widget_set_margin_start(ui.tabs[0], 10);
    ui.tabs[1] = button(header, "testTab", "Тест буфера", NULL);
    ui.mcp = button(header, "mcp", "MCP", NULL);
    gtk_widget_set_tooltip_text(ui.mcp, "Принять запрос Codex к исходникам проекта");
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
    GtkWidget *status = add(panel, box(GTK_ORIENTATION_HORIZONTAL, 12, 14), FALSE);
    ui.message = add(status, label("Запуск…", NULL, TRUE), TRUE);
    gtk_widget_set_name(ui.message, "message");
    ui.count = add(status, label("", "muted", FALSE), FALSE);

    GtkWidget *footer = add(root, box(GTK_ORIENTATION_HORIZONTAL, 10, 0), FALSE);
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
    gtk_stack_set_visible_child_name(GTK_STACK(ui.stack), "code");
    changed(ui.buffer, NULL);
    gtk_widget_show(ui.window);
    gtk_widget_grab_focus(ui.edit);
    poll(NULL);
    ui.poll_timer = g_timeout_add(350, poll, NULL);
}
