/* Built separately from the release. Runs on an isolated Xvfb display only. */
#define main start_app
#include "main.c"
#undef main
#include "ui.c"

/* All data below is synthetic. No real directory needs to exist at the displayed path. */
static const char sample_root[] = "/проект/проверка";

static void check_journal(void) {
    Json *state = json_tokener_parse("{\"phase\":\"done\",\"log\":["
        "{\"id\":\"1\",\"start\":1700000000000,\"end\":1700000000123,"
        "\"action\":\"Проверка\",\"status\":\"done\"},"
        "{\"id\":\"2\",\"start\":1700000000200,\"end\":1700000000656,"
        "\"action\":\"Папка\",\"status\":\"cancelled\"}]}");
    show_mcp(state);
    g_assert_true(gtk_widget_get_visible(mcp.journal));
    g_assert_true(gtk_widget_get_visible(mcp.table));
    g_assert_true(gtk_widget_is_sensitive(mcp.clear));
    GtkTreeIter iter;
    GtkTreeModel *model = GTK_TREE_MODEL(mcp.rows);
    g_assert_cmpint(gtk_tree_model_iter_n_children(model, NULL), ==, 2);
    g_assert_true(gtk_tree_model_get_iter_first(model, &iter));
    g_autofree char *duration = NULL, *action = NULL;
    gtk_tree_model_get(model, &iter, LOG_DURATION, &duration, LOG_ACTION, &action, -1);
    g_assert_cmpstr(action, ==, "Папка");
    g_assert_cmpstr(duration, ==, "456 мс");
    show_mcp(state);
    g_assert_true(gtk_list_store_iter_is_valid(mcp.rows, &iter));
    json_object_put(state);
    gtk_button_clicked(GTK_BUTTON(mcp.clear));
    g_assert_cmpuint(mcp.seq, >, 0);
}

static void check_session(void) {
    g_assert_true(gtk_widget_is_sensitive(mcp.probe));
    g_assert_false(gtk_widget_is_sensitive(mcp.prepare));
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
    g_assert_true(gtk_widget_is_sensitive(mcp.prepare));
    g_assert_true(gtk_widget_is_sensitive(mcp.listen));

    GString *text = g_string_new("// src/main.c  \n");
    while (text->len < 192 * 1024) g_string_append(text, "int alpha; // b\n");
    Json *review = json_tokener_parse("{\"phase\":\"review\",\"request\":\"192 KiB\"}");
    json_object_object_add(review, "preview", json_object_new_string(text->str));
    show_mcp(review);
    g_assert_nonnull(strstr(gtk_label_get_text(GTK_LABEL(mcp.notice)), "30 минут"));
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

static gboolean exercise(gpointer arg) {
    (void)arg;
    static guint phase;
    const char sample[] = "Пример GTK · Linux + Node.js 🍏\n\tline two";
    if (!ui.ready || ui.command || ui.mcp_cancel || mcp.seq || !ui.window) return G_SOURCE_CONTINUE;
    if (phase == 0) {
        if (!strstr(gtk_label_get_text(GTK_LABEL(ui.version)), CLIP_VERSION))
            return G_SOURCE_CONTINUE;
        g_assert_true(gtk_widget_get_visible(ui.login));
        g_assert_true(gtk_widget_get_sensitive(ui.receive));
        g_assert_false(gtk_widget_get_sensitive(ui.send));
        gtk_button_clicked(GTK_BUTTON(ui.tabs[1]));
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
        check_journal();
    } else if (phase == 3) {
        g_assert_cmpint(gtk_tree_model_iter_n_children(GTK_TREE_MODEL(mcp.rows), NULL), ==, 0);
        check_session();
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
        gtk_button_clicked(GTK_BUTTON(ui.tabs[0]));
        g_assert_null(mcp.panel);
        g_assert_cmpuint(ui.mcp_cancel, >, 0);
    } else if (phase == 5) {
        gtk_button_clicked(GTK_BUTTON(ui.mcp));
        g_assert_cmpuint(mcp.seq, >, 0);
    } else if (phase == 6) {
        g_assert_cmpstr(mcp.root, ==, sample_root);
        g_assert_true(gtk_toggle_button_get_active(GTK_TOGGLE_BUTTON(mcp.remember)));
        g_assert_true(gtk_widget_get_visible(mcp.forget));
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
        g_print("Linux GTK OK: embedded Node, updates, tabs, clipboard, MCP preview, sessions, log, "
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
