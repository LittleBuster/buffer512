#pragma once

#include <gtk/gtk.h>
#include <json-c/json.h>

void ui_init(void);
void ui_reply(struct json_object *msg);  /* borrowed for the duration of this call */
GtkWindow *ui_window(void);

guint bridge_send(const char *action, const char *text);
void bridge_open_release(void);
void bridge_authorize(void);
void bridge_signout(void);
void bridge_quit(void);
GdkPixbuf *bridge_icon(void);            /* borrowed */
