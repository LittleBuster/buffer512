#include "bundle.h"

#include <errno.h>
#include <gio/gio.h>
#include <glib/gstdio.h>
#include <stdio.h>
#include <string.h>

/* Read-only resources linked into the executable by build-linux.sh. */
#define RESOURCE(name) \
    extern const guint8 clip_##name[]; \
    extern const guint64 clip_##name##_size
RESOURCE(runtime);
RESOURCE(script);
RESOURCE(icon);
RESOURCE(license);

static char *run_dir, *node_path, *script_path;
static GdkPixbuf *icon;

const char *bundle_node(void) { return node_path; }
const char *bundle_js(void) { return script_path; }

void bundle_print_license(void) {
    fwrite(clip_license, 1, clip_license_size, stdout);
}

GdkPixbuf *bridge_icon(void) {
    if (!icon) {
        GInputStream *bytes = g_memory_input_stream_new_from_data(clip_icon, clip_icon_size, NULL);
        icon = gdk_pixbuf_new_from_stream(bytes, NULL, NULL);
        g_object_unref(bytes);
    }
    return icon;
}

void bundle_cleanup(void) {
    if (node_path) g_unlink(node_path);
    if (script_path) g_unlink(script_path);
    if (run_dir) {
        // The guest may have been stopped in the middle of extraction.
        const char *names[] = { "clangd", "clangd.part", "clang-format", "clang-format.part" };
        for (guint i = 0; i < G_N_ELEMENTS(names); ++i) {
            g_autofree char *path = g_build_filename(run_dir, names[i], NULL);
            g_unlink(path);
        }
        g_rmdir(run_dir);
    }
    g_clear_pointer(&node_path, g_free);
    g_clear_pointer(&script_path, g_free);
    g_clear_pointer(&run_dir, g_free);
    g_clear_object(&icon);
}

/* Never run a cached script or a previous copy of Node. Stream both assets into
 * newly created private files, checking the zlib checksum before execution. */
static gboolean unpack(const char *path, const guint8 *bytes, gsize size, GError **error) {
    g_autoptr(GFile) file = g_file_new_for_path(path);
    g_autoptr(GFileOutputStream) out = g_file_create(file, G_FILE_CREATE_PRIVATE, NULL, error);
    if (!out) return FALSE;

    g_autoptr(GInputStream) data = g_memory_input_stream_new_from_data(bytes, size, NULL);
    g_autoptr(GZlibDecompressor) codec = g_zlib_decompressor_new(G_ZLIB_COMPRESSOR_FORMAT_ZLIB);
    g_autoptr(GInputStream) input = g_converter_input_stream_new(data, G_CONVERTER(codec));
    return g_output_stream_splice(G_OUTPUT_STREAM(out), input,
                                  G_OUTPUT_STREAM_SPLICE_CLOSE_SOURCE |
                                  G_OUTPUT_STREAM_SPLICE_CLOSE_TARGET,
                                  NULL, error) >= 0;
}

static gboolean cache_error(GError **error) {
    int code = errno;
    g_set_error(error, G_FILE_ERROR, g_file_error_from_errno(code),
                "Не удалось подготовить Node.js в кэше приложения. %s", g_strerror(code));
    bundle_cleanup();
    return FALSE;
}

gboolean bundle_prepare(GError **error) {
    if (run_dir) return TRUE;
    const char *cache = g_get_user_cache_dir();
    if (g_mkdir_with_parents(cache, 0700) != 0) return cache_error(error);
    g_autofree char *dir = g_build_filename(cache, "buffer512-XXXXXX", NULL);
    if (!g_mkdtemp_full(dir, 0700)) return cache_error(error);
    run_dir = g_steal_pointer(&dir);
    node_path = g_build_filename(run_dir, "node", NULL);
    script_path = g_build_filename(run_dir, "clip512.cjs", NULL);
    if (!unpack(node_path, clip_runtime, clip_runtime_size, error) ||
        !unpack(script_path, clip_script, clip_script_size, error)) {
        bundle_cleanup();
        return FALSE;
    }
    if (g_chmod(node_path, 0700) != 0) return cache_error(error);
    return TRUE;
}
