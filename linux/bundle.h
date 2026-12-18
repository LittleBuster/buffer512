#pragma once

#include <gdk-pixbuf/gdk-pixbuf.h>
#include <glib.h>

gboolean bundle_prepare(GError **error);
const char *bundle_node(void);
const char *bundle_js(void);
void bundle_cleanup(void);
void bundle_print_license(void);
GdkPixbuf *bridge_icon(void); /* Borrowed until bundle_cleanup(). */
