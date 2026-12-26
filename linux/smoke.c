/* Built separately from the release. Runs on an isolated Xvfb display only. */
#define main start_app
#include "main.c"
#undef main
#include "ui.c"

/* All data below is synthetic. No real directory needs to exist at the displayed path. */
static const char sample_root[] = "/проект/проверка";

static Json *check_journal(void) {
    Json *state = json_tokener_parse("{\"phase\":\"done\",\"log\":["
        "{\"id\":\"1\",\"start\":1700000000200,\"end\":1700000000323,"
        "\"action\":\"Проверка\",\"status\":\"done\"},"
        "{\"id\":\"2\",\"start\":1700000000200,\"end\":1700000000656,"
        "\"action\":\"Папка\",\"status\":\"cancelled\"}]}");
    /* Supply older events last. Reversing the array would put them at the top. */
    Json *events = get(state, "log");
    for (int i = 2; i < JOURNAL_LIMIT; i++) {
        Json *event = json_tokener_parse("{\"action\":\"Ранее\",\"status\":\"done\"}");
        g_autofree char *id = g_strdup_printf("history-%d", i);
        json_object_object_add(event, "id", json_object_new_string(id));
        json_object_object_add(event, "start", json_object_new_int64(1700000000000 + i));
        json_object_object_add(event, "end", json_object_new_int64(1700000000001 + i));
        json_object_array_add(events, event);
    }
    show_mcp(state);
    g_assert_true(gtk_widget_get_visible(mcp.journal));
    g_assert_true(gtk_widget_get_visible(mcp.table));
    g_assert_true(gtk_widget_is_sensitive(mcp.clear));
    GtkTreeIter iter;
    GtkTreeModel *model = GTK_TREE_MODEL(mcp.rows);
    g_assert_cmpint(gtk_tree_model_iter_n_children(model, NULL), ==, JOURNAL_LIMIT);
    g_assert_true(gtk_tree_model_get_iter_first(model, &iter));
    g_autofree char *duration = NULL, *action = NULL;
    gtk_tree_model_get(model, &iter, LOG_DURATION, &duration, LOG_ACTION, &action, -1);
    g_assert_cmpstr(action, ==, "Папка");
    g_assert_cmpstr(duration, ==, "456 мс");
    show_mcp(state);
    g_assert_true(gtk_list_store_iter_is_valid(mcp.rows, &iter));
    return state;
}

/* Run across GTK layout cycles to exercise an actual scrolled list under Xvfb. */
static gboolean check_scroll(void) {
    static Json *state;
    static double position;
    static guint step;
    if (!state) {
        state = check_journal();
        return FALSE;
    }
    Json *events = get(state, "log");
    GtkAdjustment *offset = gtk_scrolled_window_get_vadjustment(GTK_SCROLLED_WINDOW(mcp.table));
    double top = gtk_adjustment_get_lower(offset);
    if (step == 0) {
        if (gtk_adjustment_get_upper(offset) <= gtk_adjustment_get_page_size(offset)) return FALSE;
        gtk_adjustment_set_value(offset, top + 90);
        position = gtk_adjustment_get_value(offset);
        g_assert_cmpfloat(position, >, top);
        show_mcp(state);
        g_assert_cmpfloat(gtk_adjustment_get_value(offset), ==, position);
        json_object_array_put_idx(events, 1, json_tokener_parse(
            "{\"id\":\"2\",\"start\":1700000000200,\"end\":1700000000700,"
            "\"action\":\"Обновлено\",\"status\":\"done\"}"));
        show_mcp(state);
        step++;
        return FALSE;
    }
    if (step == 1) {
        g_assert_cmpfloat(gtk_adjustment_get_value(offset), ==, position);
        /* A full log rolls over without changing length. Newest wins the time tie. */
        json_object_array_del_idx(events, 0, 1);
        json_object_array_add(events, json_tokener_parse(
            "{\"id\":\"3\",\"start\":1700000000200,\"end\":1700000000800,"
            "\"action\":\"Новое\",\"status\":\"done\"}"));
        show_mcp(state);
        step++;
        return FALSE;
    }
    g_assert_cmpfloat(gtk_adjustment_get_value(offset), ==, top);
    GtkTreeIter iter;
    GtkTreeModel *model = GTK_TREE_MODEL(mcp.rows);
    g_assert_true(gtk_tree_model_get_iter_first(model, &iter));
    g_autofree char *action = NULL, *previous = NULL;
    gtk_tree_model_get(model, &iter, LOG_ACTION, &action, -1);
    g_assert_cmpstr(action, ==, "Новое");
    g_assert_true(gtk_tree_model_iter_next(model, &iter));
    gtk_tree_model_get(model, &iter, LOG_ACTION, &previous, -1);
    g_assert_cmpstr(previous, ==, "Обновлено");
    json_object_put(state);
    state = NULL;
    gtk_button_clicked(GTK_BUTTON(mcp.clear));
    g_assert_cmpuint(mcp.seq, >, 0);
    return TRUE;
}

static void check_session(void) {
    g_assert_true(gtk_widget_is_sensitive(mcp.probe));
    g_assert_false(gtk_widget_is_sensitive(mcp.prepare));
    g_assert_false(gtk_widget_is_sensitive(mcp.listen_change));
    g_assert_false(gtk_widget_is_sensitive(mcp.start_edits));
    g_assert_cmpstr(gtk_button_get_label(GTK_BUTTON(mcp.start_edits)), ==, "Сессия MCP");
    g_assert_false(gtk_widget_get_visible(mcp.mode));
    g_assert_false(gtk_widget_get_visible(mcp.git));
    g_assert_false(gtk_widget_get_visible(mcp.enable_edits));
    g_assert_false(gtk_widget_get_visible(mcp.apply_change));
    g_assert_false(gtk_toggle_button_get_active(GTK_TOGGLE_BUTTON(mcp.remember)));
    g_assert_false(gtk_widget_get_visible(mcp.share));
    Json *probe = json_tokener_parse("{\"phase\":\"probing\"}");
    show_mcp(probe);
    json_object_put(probe);
    g_assert_true(mcp.polling);
    g_assert_false(gtk_widget_get_visible(mcp.folder));
    g_assert_false(gtk_widget_get_visible(mcp.share));
    mcp.root = g_strdup(sample_root);
    display_folder();
    show_mcp(NULL);
    g_assert_true(gtk_toggle_button_get_active(GTK_TOGGLE_BUTTON(mcp.remember)));
    g_assert_null(load_folder());
    gtk_toggle_button_set_active(GTK_TOGGLE_BUTTON(mcp.remember), FALSE);
    show_mcp(NULL);
    g_assert_false(gtk_toggle_button_get_active(GTK_TOGGLE_BUTTON(mcp.remember)));
    g_assert_true(gtk_widget_is_sensitive(mcp.prepare));
    g_assert_true(gtk_widget_is_sensitive(mcp.listen));
    g_assert_true(gtk_widget_is_sensitive(mcp.listen_change));
    g_assert_true(gtk_widget_is_sensitive(mcp.start_edits));

    GString *text = g_string_new("// src/main.c  \n");
    while (text->len < 192 * 1024) g_string_append(text, "int alpha; // b\n");
    Json *review = json_tokener_parse("{\"phase\":\"review\",\"request\":\"192 KiB\"}");
    json_object_object_add(review, "preview", json_object_new_string(text->str));
    show_mcp(review);
    g_assert_nonnull(strstr(gtk_label_get_text(GTK_LABEL(mcp.notice)), "до закрытия проекта"));
    g_assert_nonnull(strstr(gtk_label_get_text(GTK_LABEL(mcp.notice)), "завершения процесса MCP"));
    g_assert_false(gtk_widget_get_visible(mcp.journal));
    g_assert_true(gtk_widget_get_visible(mcp.share));
    g_assert_true(gtk_widget_is_sensitive(mcp.share));
    g_assert_false(gtk_widget_get_visible(mcp.approve));
    g_assert_false(gtk_widget_get_visible(mcp.listen));
    GtkTextView *view = GTK_TEXT_VIEW(gtk_bin_get_child(GTK_BIN(mcp.preview)));
    GtkTextBuffer *buffer = gtk_text_view_get_buffer(view);
    g_assert_cmpint(gtk_text_buffer_get_char_count(buffer), ==, 192 * 1024);
    g_string_free(text, TRUE);
    GtkTextIter position;
    gtk_text_buffer_get_iter_at_offset(buffer, &position, 4000);
    gtk_text_buffer_place_cursor(buffer, &position);
    show_mcp(review);
    gtk_text_buffer_get_iter_at_mark(buffer, &position, gtk_text_buffer_get_insert(buffer));
    g_assert_cmpint(gtk_text_iter_get_offset(&position), ==, 4000);
    g_assert_null(load_folder());

    show_mcp(NULL);
    gtk_toggle_button_set_active(GTK_TOGGLE_BUTTON(mcp.remember), TRUE);
    json_object_object_add(review, "saved", json_object_new_boolean(TRUE));
    show_mcp(review);
    json_object_put(review);
    g_assert_true(mcp.saved_review);
    g_assert_nonnull(strstr(gtk_label_get_text(GTK_LABEL(mcp.notice)), "close_project"));
    g_assert_null(load_folder());
    mcp.saving = TRUE; /* Simulate approval, without actually transmitting any code. */
    Json *inviting = json_tokener_parse("{\"phase\":\"inviting\",\"message\":\"open_project\"}");
    show_mcp(inviting);
    json_object_put(inviting);
    g_assert_true(mcp.polling);
    g_assert_false(gtk_widget_get_visible(mcp.share));
    g_assert_null(load_folder());
    Json *done = json_tokener_parse("{\"phase\":\"done\",\"saved\":true}");
    show_mcp(done);
    json_object_put(done);
    g_autofree char *stored = load_folder();
    g_assert_cmpstr(stored, ==, sample_root);
    g_autofree char *file = g_build_filename(g_get_user_config_dir(), "clip512", "mcp-folder", NULL);
    struct stat st;
    g_assert_cmpint(g_stat(file, &st), ==, 0);
    g_assert_cmpint(st.st_mode & 0777, ==, 0600);
}

static void check_change(void) {
    Json *change = json_tokener_parse("{\"phase\":\"reviewChange\","
        "\"request\":\"Изменение · src/main.c\",\"preview\":\"-old\\n+new\"}");
    show_mcp(change);
    g_assert_true(gtk_widget_get_visible(mcp.apply_change));
    g_assert_true(gtk_widget_is_sensitive(mcp.apply_change));
    g_assert_false(gtk_widget_get_can_default(mcp.apply_change));
    g_assert_false(gtk_widget_get_receives_default(mcp.apply_change));
    g_assert_true(gtk_window_get_focus(ui_window()) == mcp.decline);
    g_assert_false(gtk_widget_get_visible(mcp.share));
    g_assert_false(gtk_widget_get_visible(mcp.approve));
    g_assert_true(gtk_widget_get_visible(mcp.request));
    GtkWidget *title = gtk_bin_get_child(GTK_BIN(mcp.request));
    g_assert_true(gtk_style_context_has_class(gtk_widget_get_style_context(title), "change"));
    GtkTextBuffer *buffer = gtk_text_view_get_buffer(GTK_TEXT_VIEW(title));
    GtkTextIter start, end;
    gtk_text_buffer_get_bounds(buffer, &start, &end);
    g_autofree char *path = gtk_text_buffer_get_text(buffer, &start, &end, TRUE);
    g_assert_cmpstr(path, ==, str(change, "request"));
    show_mcp(change);
    json_object_put(change);
    g_assert_cmpuint(mcp.seq, ==, 0);
    show_mcp(NULL);
    g_assert_false(gtk_widget_get_visible(mcp.apply_change));
    g_assert_false(gtk_style_context_has_class(gtk_widget_get_style_context(title), "change"));
}

static void check_edit_session(void) {
    /* No real invitation or permission is sent in this UI test. */
    Json *pairing = json_tokener_parse("{\"phase\":\"pairing\",\"message\":\"start_edit_session\"}");
    show_mcp(pairing);
    json_object_put(pairing);
    g_assert_true(mcp.polling);
    g_assert_false(gtk_widget_get_visible(mcp.choose));
    g_assert_false(gtk_widget_get_visible(mcp.mode));
    g_assert_false(gtk_widget_get_visible(mcp.enable_edits));
    g_assert_cmpstr(gtk_label_get_text(GTK_LABEL(mcp.status)), ==, "start_edit_session");

    Json *confirm = json_tokener_parse("{\"phase\":\"confirmEdits\","
        "\"request\":\"Код сверки 12345678\",\"message\":\"Сверь код с Mac.\"}");
    show_mcp(confirm);
    g_assert_true(gtk_widget_is_sensitive(mcp.enable_edits));
    g_assert_true(gtk_widget_get_visible(mcp.enable_edits));
    g_assert_cmpstr(gtk_button_get_label(GTK_BUTTON(mcp.enable_edits)), ==, "Разрешить");
    g_assert_true(gtk_widget_get_visible(mcp.mode));
    g_assert_true(gtk_widget_is_sensitive(mcp.mode));
    GtkComboBox *mode = GTK_COMBO_BOX(mcp.mode);
    GtkToggleButton *git = GTK_TOGGLE_BUTTON(mcp.git);
    g_assert_true(gtk_widget_get_visible(mcp.git));
    g_assert_cmpstr(gtk_combo_box_get_active_id(mode), ==, "both");
    g_assert_true(gtk_toggle_button_get_active(git));
    g_assert_cmpstr(permission_action(), ==, "mcpEnableBothGit");
    g_assert_nonnull(strstr(gtk_label_get_text(GTK_LABEL(mcp.notice)), "push и удаление веток на Ubuntu и origin"));
    g_assert_nonnull(strstr(gtk_label_get_text(GTK_LABEL(mcp.notice)), "фрагменты кода"));
    g_assert_nonnull(strstr(gtk_label_get_text(GTK_LABEL(mcp.notice)), "без ограничения по времени"));
    g_assert_false(gtk_widget_get_can_default(mcp.enable_edits));
    g_assert_false(gtk_widget_get_receives_default(mcp.enable_edits));
    g_assert_true(gtk_window_get_focus(ui_window()) == mcp.close);
    g_assert_cmpuint(mcp.review_ticks, >, 0);
    g_assert_cmpstr(gtk_label_get_text(GTK_LABEL(mcp.status)), ==, str(confirm, "message"));
    g_assert_nonnull(strstr(gtk_label_get_text(GTK_LABEL(mcp.notice)), ".buffer512-trash"));
    g_assert_true(gtk_widget_get_visible(mcp.request));
    GtkWidget *view = gtk_bin_get_child(GTK_BIN(mcp.request));
    GtkTextBuffer *buffer = gtk_text_view_get_buffer(GTK_TEXT_VIEW(view));
    GtkTextIter start, end;
    gtk_text_buffer_get_bounds(buffer, &start, &end);
    g_autofree char *details = gtk_text_buffer_get_text(buffer, &start, &end, TRUE);
    g_assert_nonnull(strstr(details, str(confirm, "request")));
    g_assert_nonnull(strstr(details, sample_root));
    g_assert_true(gtk_combo_box_set_active_id(mode, "edits"));
    gtk_toggle_button_set_active(git, FALSE);
    g_assert_cmpstr(permission_action(), ==, "mcpEnableEdits");
    gtk_toggle_button_set_active(git, TRUE);
    g_assert_cmpstr(permission_action(), ==, "mcpEnableEditsGit");
    g_assert_nonnull(strstr(gtk_label_get_text(GTK_LABEL(mcp.notice)), "слияние, push и удаление веток на Ubuntu и origin"));
    g_assert_true(gtk_combo_box_set_active_id(mode, "index"));
    g_assert_cmpstr(permission_action(), ==, "mcpEnableIndexGit");
    g_assert_nonnull(strstr(gtk_label_get_text(GTK_LABEL(mcp.notice)), "только статус, ветки, история и diff"));
    g_assert_null(strstr(gtk_label_get_text(GTK_LABEL(mcp.notice)), "push"));
    g_assert_nonnull(strstr(gtk_label_get_text(GTK_LABEL(mcp.notice)), "Изменять файлы нельзя"));
    g_assert_nonnull(strstr(gtk_label_get_text(GTK_LABEL(mcp.notice)), "через буфер"));
    show_mcp(confirm); /* Polling should preserve an unfinished choice. */
    g_assert_cmpstr(gtk_combo_box_get_active_id(mode), ==, "index");
    g_assert_true(gtk_toggle_button_get_active(git));
    gtk_toggle_button_set_active(git, FALSE);
    show_mcp(confirm);
    g_assert_false(gtk_toggle_button_get_active(git));
    g_assert_cmpstr(permission_action(), ==, "mcpEnableIndex");
    g_assert_null(strstr(gtk_label_get_text(GTK_LABEL(mcp.notice)), "Git"));
    g_assert_true(gtk_combo_box_set_active_id(mode, "both"));
    g_assert_cmpstr(permission_action(), ==, "mcpEnableBoth");
    g_assert_true(gtk_combo_box_set_active_id(mode, "index"));
    show_mcp(NULL);
    g_assert_false(gtk_widget_get_visible(mcp.mode));
    show_mcp(confirm);
    g_assert_cmpstr(gtk_combo_box_get_active_id(mode), ==, "both");
    g_assert_true(gtk_toggle_button_get_active(git));
    g_assert_cmpstr(permission_action(), ==, "mcpEnableBothGit");
    g_assert_nonnull(strstr(gtk_label_get_text(GTK_LABEL(mcp.notice)), "push и удаление веток на Ubuntu и origin"));
    json_object_put(confirm);
    g_assert_cmpuint(mcp.seq, ==, 0);

    /* The server's active mode supersedes the last visible local choice. */
    g_assert_true(store_folder(NULL));
    g_assert_null(load_folder());
    mcp.saving = TRUE; /* Remember the folder only once permission was granted. */
    Json *active = json_tokener_parse("{\"phase\":\"editing\",\"mode\":\"index\",\"message\":\"Сессия открыта.\"}");
    show_mcp(active);
    g_autofree char *remembered = load_folder();
    g_assert_cmpstr(remembered, ==, sample_root);
    g_assert_false(mcp.saving);
    g_assert_null(strstr(gtk_label_get_text(GTK_LABEL(mcp.notice)), "Git"));
    json_object_object_add(active, "git", json_object_new_boolean(TRUE));
    show_mcp(active);
    g_assert_nonnull(strstr(gtk_label_get_text(GTK_LABEL(mcp.notice)), "Git (чтение)"));
    json_object_object_add(active, "mode", json_object_new_string("both"));
    show_mcp(active);
    g_assert_nonnull(strstr(gtk_label_get_text(GTK_LABEL(mcp.notice)), "Git (push и удаление веток)"));
    json_object_put(active);
    g_assert_true(mcp.polling);
    g_assert_true(gtk_style_context_has_class(gtk_widget_get_style_context(mcp.heading), "live"));
    g_assert_cmpstr(gtk_label_get_text(GTK_LABEL(mcp.status)), ==, "Сессия открыта.");
    g_assert_nonnull(strstr(gtk_label_get_text(GTK_LABEL(mcp.heading)), "Сессия MCP активна"));
    g_assert_nonnull(strstr(gtk_label_get_text(GTK_LABEL(mcp.notice)), "Индекс и правки"));
    g_assert_nonnull(strstr(gtk_label_get_text(GTK_LABEL(mcp.notice)), "без ограничения по времени"));
    g_assert_nonnull(strstr(gtk_label_get_text(GTK_LABEL(mcp.notice)), "сменить вкладку или закрыть приложение"));
    g_assert_true(gtk_widget_get_visible(mcp.journal));
    g_assert_false(gtk_widget_get_visible(mcp.choose));
    g_assert_false(gtk_widget_get_visible(mcp.start_edits));
    g_assert_false(gtk_widget_get_visible(mcp.mode));
    g_assert_false(gtk_widget_get_visible(mcp.git));
    g_assert_false(gtk_widget_get_visible(mcp.enable_edits));
    g_assert_false(gtk_widget_get_visible(mcp.listen_change));
    g_assert_false(gtk_widget_get_visible(mcp.listen));
    g_assert_false(gtk_widget_get_visible(mcp.prepare));
    g_assert_true(gtk_widget_is_sensitive(mcp.close));
    g_assert_cmpstr(gtk_button_get_label(GTK_BUTTON(mcp.close)), ==, "Завершить сессию");
}

static void check_index_window(void) {
    Json *state = json_tokener_parse("{\"phase\":\"editing\",\"mode\":\"index\","
        "\"indexStatus\":{\"phase\":\"counting\",\"total\":null,\"eta\":null,\"elapsed\":1}}");
    show_mcp(state);
    g_assert_true(gtk_widget_get_visible(mcp.index_button));
    g_assert_null(index_view.window);
    gtk_button_clicked(GTK_BUTTON(mcp.index_button));
    GtkWidget *window = index_view.window;
    g_assert_true(gtk_widget_get_visible(window));
    g_assert_false(gtk_window_get_modal(GTK_WINDOW(window)));
    g_assert_true(gtk_window_get_transient_for(GTK_WINDOW(window)) == ui_window());
    g_assert_cmpstr(gtk_label_get_text(GTK_LABEL(index_view.percent)), ==, "");
    g_assert_cmpstr(gtk_label_get_text(GTK_LABEL(index_view.eta)), ==, "Оцениваю…");
    gtk_button_clicked(GTK_BUTTON(mcp.index_button));
    g_assert_true(window == index_view.window);

    json_object_object_add(state, "indexStatus", json_tokener_parse("{\"phase\":\"indexing\","
        "\"processed\":30,\"total\":120,\"elapsed\":21,\"eta\":65,\"rate\":1.4,\"skipped\":2}"));
    show_mcp(state);
    g_assert_nonnull(strstr(gtk_button_get_label(GTK_BUTTON(mcp.index_button)), "25 %"));
    g_assert_cmpfloat(gtk_progress_bar_get_fraction(GTK_PROGRESS_BAR(index_view.bar)), ==, 0.25);
    g_assert_cmpstr(gtk_label_get_text(GTK_LABEL(index_view.processed)), ==, "Обработано 30 из 120");
    g_assert_cmpstr(gtk_label_get_text(GTK_LABEL(index_view.skipped)), ==, "Пропущено 2");
    g_assert_cmpstr(gtk_label_get_text(GTK_LABEL(index_view.eta)), ==, "1 мин 05 с");
    g_assert_cmpstr(gtk_label_get_text(GTK_LABEL(index_view.elapsed)), ==, "21 с");
    g_assert_cmpstr(gtk_label_get_text(GTK_LABEL(index_view.totals[1])), ==, "—");
    gtk_widget_destroy(window);
    g_assert_null(index_view.window);
    g_assert_true(mcp.polling);
    g_assert_cmpuint(mcp.seq, ==, 0);

    json_object_object_add(state, "indexStatus", json_tokener_parse("{\"phase\":\"finalizing\","
        "\"processed\":120,\"total\":120}"));
    show_mcp(state);
    g_assert_null(index_view.window);
    gtk_button_clicked(GTK_BUTTON(mcp.index_button));
    g_assert_cmpstr(gtk_label_get_text(GTK_LABEL(index_view.percent)), ==, "");
    json_object_object_add(state, "mode", json_object_new_string("both"));
    json_object_object_add(state, "indexStatus", json_tokener_parse("{\"phase\":\"ready\","
        "\"processed\":120,\"total\":120,\"files\":118,\"functions\":603,\"structs\":72,\"macros\":0}"));
    show_mcp(state);
    g_assert_nonnull(strstr(gtk_button_get_label(GTK_BUTTON(mcp.index_button)), "Индекс готов"));
    g_assert_cmpfloat(gtk_progress_bar_get_fraction(GTK_PROGRESS_BAR(index_view.bar)), ==, 1.);
    g_assert_cmpstr(gtk_label_get_text(GTK_LABEL(index_view.totals[0])), ==, "118");
    g_assert_cmpstr(gtk_label_get_text(GTK_LABEL(index_view.totals[1])), ==, "603");
    g_assert_cmpstr(gtk_label_get_text(GTK_LABEL(index_view.totals[2])), ==, "72");
    g_assert_cmpstr(gtk_label_get_text(GTK_LABEL(index_view.totals[3])), ==, "0");

    json_object_object_add(state, "indexStatus", json_tokener_parse("{\"phase\":\"error\"}"));
    show_mcp(state);
    g_assert_cmpstr(gtk_label_get_text(GTK_LABEL(index_view.phase)), ==, "Ошибка индексации");
    g_assert_cmpstr(gtk_label_get_text(GTK_LABEL(index_view.totals[0])), ==, "—");
    json_object_object_add(state, "mode", json_object_new_string("edits"));
    show_mcp(state);
    g_assert_false(gtk_widget_get_visible(mcp.index_button));
    g_assert_null(index_view.window);
    g_assert_null(mcp.index_status);
    json_object_object_add(state, "mode", json_object_new_string("index"));
    show_mcp(state);
    json_object_put(state);
    gtk_button_clicked(GTK_BUTTON(mcp.index_button));
    g_assert_nonnull(index_view.window);
    g_assert_cmpuint(mcp.seq, ==, 0);
}

static void check_initial_tab(void) {
    GList *header = gtk_container_get_children(GTK_CONTAINER(gtk_widget_get_parent(ui.mcp)));
    gint position = g_list_index(header, ui.mcp);
    g_assert_cmpint(position, >=, 0);
    g_assert_cmpint(g_list_index(header, ui.tabs[0]), ==, position + 1);
    g_assert_cmpint(g_list_index(header, ui.tabs[1]), ==, position + 2);
    g_list_free(header);
    g_assert_nonnull(mcp.panel);
    g_assert_true(gtk_stack_get_visible_child(GTK_STACK(ui.stack)) == mcp.panel);
    g_assert_true(gtk_style_context_has_class(gtk_widget_get_style_context(ui.mcp), "selected"));
    g_assert_false(mcp.polling);
    g_assert_null(mcp.root);
    g_assert_true(gtk_widget_is_sensitive(mcp.choose));
    g_assert_false(gtk_widget_is_sensitive(mcp.start_edits));
    g_assert_false(gtk_widget_get_visible(mcp.enable_edits));
    g_assert_false(gtk_widget_get_visible(mcp.close));
    g_assert_false(gtk_widget_get_visible(mcp.index_button));
    g_assert_true(gtk_widget_is_sensitive(ui.help));
    g_assert_true(gtk_widget_is_sensitive(ui.updates));
    g_assert_true(gtk_widget_get_visible(mcp.journal));
    g_assert_true(gtk_widget_get_visible(mcp.empty));
    g_assert_true(gtk_widget_get_visible(mcp.clear));
    g_assert_false(gtk_widget_is_sensitive(mcp.clear));
    GList *journal = gtk_container_get_children(GTK_CONTAINER(gtk_widget_get_parent(mcp.clear)));
    g_assert_cmpstr(gtk_label_get_text(GTK_LABEL(journal->data)), ==, "Журнал MCP");
    g_list_free(journal);
}

static gboolean exercise(gpointer arg) {
    (void)arg;
    static gint phase = -1;
    const char sample[] = "Пример GTK · Linux + Node.js 🍏\n\tline two";
    if (!ui.ready || ui.command || ui.mcp_cancel || mcp.seq || !ui.window) return G_SOURCE_CONTINUE;
    if (phase == -1) {
        check_initial_tab();
        gtk_button_clicked(GTK_BUTTON(ui.tabs[0]));
        g_assert_null(mcp.panel);
        g_assert_cmpuint(ui.mcp_cancel, >, 0);
    } else if (phase == 0) {
        g_assert_cmpstr(gtk_stack_get_visible_child_name(GTK_STACK(ui.stack)), ==, "code");
        if (!strstr(gtk_label_get_text(GTK_LABEL(ui.version)), CLIP_VERSION))
            return G_SOURCE_CONTINUE;
        g_assert_true(gtk_widget_get_visible(ui.login));
        g_assert_true(gtk_widget_get_sensitive(ui.receive));
        g_assert_false(gtk_widget_get_sensitive(ui.send));
        gtk_button_clicked(GTK_BUTTON(ui.tabs[1]));
        g_assert_cmpstr(gtk_stack_get_visible_child_name(GTK_STACK(ui.stack)), ==, "test");
        g_assert_true(ui.testing);
        g_assert_true(gtk_widget_get_visible(ui.test));
        gtk_button_clicked(GTK_BUTTON(ui.tabs[0]));
        gtk_text_buffer_set_text(ui.buffer, sample, -1);
        g_assert_true(gtk_widget_get_sensitive(ui.copy));
        gtk_button_clicked(GTK_BUTTON(ui.copy));
    } else if (phase == 1) {
        g_autofree char *data = gtk_clipboard_wait_for_text(board);
        g_assert_cmpstr(data, ==, sample);
        g_assert_true(gtk_widget_get_sensitive(ui.mcp));
        gtk_button_clicked(GTK_BUTTON(ui.mcp));
        g_assert_true(gtk_stack_get_visible_child(GTK_STACK(ui.stack)) == mcp.panel);
        g_assert_cmpuint(mcp.seq, >, 0);
        g_assert_false(gtk_widget_get_sensitive(ui.send));
        g_assert_false(gtk_widget_get_sensitive(mcp.listen));
        g_assert_false(gtk_widget_get_visible(mcp.approve));
    } else if (phase == 2) {
        if (!check_scroll()) return G_SOURCE_CONTINUE;
    } else if (phase == 3) {
        g_assert_cmpint(gtk_tree_model_iter_n_children(GTK_TREE_MODEL(mcp.rows), NULL), ==, 0);
        check_session();
        check_change();
        /* Drive the local view without requesting or sending a real file. */
        Json *request = json_tokener_parse("{\"phase\":\"request\",\"request\":\"test.c\"}");
        show_mcp(request);
        json_object_put(request);
        g_assert_true(gtk_widget_get_visible(mcp.inspect));
        g_assert_false(gtk_widget_get_visible(mcp.approve));
        Json *preview = json_tokener_parse("{\"phase\":\"preview\",\"request\":\"test.c\",\"preview\":\"<test>\"}");
        show_mcp(preview);
        json_object_put(preview);
        g_assert_true(gtk_widget_get_visible(mcp.decline));
        g_assert_true(gtk_widget_get_visible(mcp.approve));
        GtkWidget *view = gtk_bin_get_child(GTK_BIN(mcp.preview));
        g_assert_false(gtk_text_view_get_editable(GTK_TEXT_VIEW(view)));
        gtk_button_clicked(GTK_BUTTON(mcp.close));
        g_assert_cmpuint(mcp.seq, >, 0);
    } else if (phase == 4) {
        g_assert_false(gtk_widget_get_visible(mcp.preview));
        check_edit_session();
        check_index_window();
        g_assert_false(gtk_widget_is_sensitive(ui.help));
        g_assert_false(gtk_widget_is_sensitive(ui.updates));
        gtk_button_clicked(GTK_BUTTON(ui.tabs[0]));
        g_assert_null(mcp.panel);
        g_assert_null(index_view.window);
        g_assert_false(mcp.polling);
        g_assert_cmpuint(ui.mcp_cancel, >, 0);
    } else if (phase == 5) {
        gtk_button_clicked(GTK_BUTTON(ui.mcp));
        g_assert_cmpuint(mcp.seq, >, 0);
    } else if (phase == 6) {
        g_assert_cmpstr(mcp.root, ==, sample_root);
        g_assert_true(gtk_toggle_button_get_active(GTK_TOGGLE_BUTTON(mcp.remember)));
        g_assert_true(gtk_widget_get_visible(mcp.forget));
        g_assert_true(gtk_widget_is_sensitive(mcp.start_edits));
        g_assert_false(gtk_widget_get_visible(mcp.enable_edits));
        g_assert_false(gtk_style_context_has_class(gtk_widget_get_style_context(mcp.heading), "live"));
        g_assert_false(mcp.polling);
        g_assert_cmpuint(mcp.seq, ==, 0);
        gtk_button_clicked(GTK_BUTTON(mcp.forget));
        g_assert_null(load_folder());
        g_assert_null(mcp.root);
        g_assert_false(gtk_toggle_button_get_active(GTK_TOGGLE_BUTTON(mcp.remember)));
        gtk_button_clicked(GTK_BUTTON(ui.tabs[0]));
    } else if (phase == 7) {
        g_autofree char *text = editor_text();
        g_assert_cmpstr(text, ==, sample);
        g_autofree char *data = gtk_clipboard_wait_for_text(board);
        g_assert_cmpstr(data, ==, sample);
        gtk_text_buffer_set_text(ui.buffer, "", -1);
        gtk_button_clicked(GTK_BUTTON(ui.receive));
    } else if (phase == 8) {
        g_assert_true(ui.busy);
        g_assert_true(gtk_widget_get_visible(ui.cancel));
        gtk_button_clicked(GTK_BUTTON(ui.cancel));
    } else {
        g_assert_false(ui.busy);
        g_assert_true(gtk_widget_get_sensitive(ui.receive));
        gtk_widget_destroy(ui.window);
        g_print("Linux GTK OK: embedded Node, updates, tabs, clipboard, MCP preview, sessions, index window, log, "
                "private folder preferences, receive and cancel.\n");
        return G_SOURCE_REMOVE;
    }
    phase++;
    return G_SOURCE_CONTINUE;
}

int main(int argc, char **argv) {
    g_assert_cmpstr(g_getenv("CLIP512_TEST_DISPLAY"), ==, "isolated-xvfb");
    g_autofree char *config = g_build_filename(g_get_home_dir(), "mcp-test-config-XXXXXX", NULL);
    g_assert_nonnull(g_mkdtemp(config));
    g_assert_true(g_setenv("XDG_CONFIG_HOME", config, TRUE));
    g_assert_cmpstr(g_get_user_config_dir(), ==, config);
    g_timeout_add(150, exercise, NULL);
    int result = start_app(argc, argv);
    g_autofree char *folder = g_build_filename(config, "clip512", NULL);
    g_rmdir(folder);
    g_rmdir(config);
    return result;
}
