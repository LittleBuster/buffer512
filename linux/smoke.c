/* Built separately from the release. Runs on an isolated Xvfb display only. */
#define main start_app
#include "main.c"
#undef main
#include "ui.c"

static gboolean exercise(gpointer arg) {
    (void)arg;
    static guint phase;
    const char sample[] = "Пример GTK · Linux + Node.js 🍏\n\tline two";
    if (!ui.ready || ui.command || ui.mcp_cancel || !ui.window) return G_SOURCE_CONTINUE;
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
        g_assert_true(gtk_widget_get_visible(mcp.dialog));
        g_assert_false(gtk_widget_get_sensitive(ui.send));
        g_assert_false(gtk_widget_get_sensitive(mcp.listen));
        g_assert_false(gtk_widget_get_visible(mcp.approve));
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
        g_assert_null(mcp.dialog);
        g_assert_cmpuint(ui.mcp_cancel, >, 0);
    } else if (phase == 2) {
        g_autofree char *text = editor_text();
        g_assert_cmpstr(text, ==, sample);
        g_autofree char *data = gtk_clipboard_wait_for_text(board);
        g_assert_cmpstr(data, ==, sample);
        gtk_text_buffer_set_text(ui.buffer, "", -1);
        gtk_button_clicked(GTK_BUTTON(ui.receive));
    } else if (phase == 3) {
        g_assert_true(ui.busy);
        g_assert_true(gtk_widget_get_visible(ui.cancel));
        gtk_button_clicked(GTK_BUTTON(ui.cancel));
    } else {
        g_assert_false(ui.busy);
        g_assert_true(gtk_widget_get_sensitive(ui.receive));
        gtk_widget_destroy(ui.window);
        g_print("Linux GTK OK: embedded Node, updates, tabs, clipboard, MCP preview, receive and cancel.\n");
        return G_SOURCE_REMOVE;
    }
    phase++;
    return G_SOURCE_CONTINUE;
}

int main(int argc, char **argv) {
    g_assert_cmpstr(g_getenv("CLIP512_TEST_DISPLAY"), ==, "isolated-xvfb");
    g_timeout_add(150, exercise, NULL);
    return start_app(argc, argv);
}
