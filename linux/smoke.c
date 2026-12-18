/* Built separately from the release. Runs on an isolated Xvfb display only. */
#define main start_app
#include "main.c"
#undef main
#include "ui.c"

static gboolean exercise(gpointer arg) {
    (void)arg;
    static guint phase;
    const char sample[] = "Пример GTK · Linux + Node.js 🍏\n\tline two";
    if (!ui.ready || ui.command || !ui.window) return G_SOURCE_CONTINUE;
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
        gtk_text_buffer_set_text(ui.buffer, "", -1);
        gtk_button_clicked(GTK_BUTTON(ui.receive));
    } else if (phase == 2) {
        g_assert_true(ui.busy);
        g_assert_true(gtk_widget_get_visible(ui.cancel));
        gtk_button_clicked(GTK_BUTTON(ui.cancel));
    } else {
        g_assert_false(ui.busy);
        g_assert_true(gtk_widget_get_sensitive(ui.receive));
        gtk_widget_destroy(ui.window);
        g_print("Linux GTK OK: embedded Node, update state, tabs, clipboard, receive and cancel.\n");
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
