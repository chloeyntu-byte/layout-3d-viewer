"""Lifecycle checks for the embedded preview that need an X display (skipped otherwise)."""
from __future__ import absolute_import

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from native import embed  # noqa: E402

# Same order a host must follow: before anything imports tkinter (no-op when not needed or too late).
embed.prepare_runtime()


@unittest.skipUnless(os.environ.get('DISPLAY') and embed.available()[0], 'needs an X display with OpenGL')
class PreviewLifecycleTest(unittest.TestCase):
    def setUp(self):
        import tkinter
        self.root = tkinter.Tk()
        self.errors = []
        self.root.report_callback_exception = lambda kind, value, trace: self.errors.append(value)

    def tearDown(self):
        try:
            self.root.destroy()
        except Exception:
            pass

    def _pump(self, milliseconds):
        done = []
        self.root.after(milliseconds, lambda: done.append(True))
        while not done:
            self.root.update()

    def test_context_failure_degrades_without_tk_errors(self):
        from native import gl_view

        def broken(view):
            raise RuntimeError('injected context failure')
        saved = gl_view.LayoutGLView.tkCreateContext
        gl_view.LayoutGLView.tkCreateContext = broken
        try:
            holder = __import__('tkinter').Frame(self.root)
            holder.pack(fill='both', expand=True)
            preview = embed.Preview3D(holder)
            preview.pack(fill='both', expand=True)
            preview.set_scene(embed.scene_from_geometry([{'layer': 'M1', 'bbox': [[0, 0], [1, 1]]}]))
            self._pump(400)
            self.assertFalse(preview.ok)
            self.assertIn('injected', preview.reason)
            self.assertIsNone(preview.view)
            holder.destroy()
            self._pump(300)
        finally:
            gl_view.LayoutGLView.tkCreateContext = saved
        self.assertEqual(self.errors, [])

    def test_parent_destroy_cancels_pending_update(self):
        import tkinter
        holder = tkinter.Frame(self.root)
        holder.pack(fill='both', expand=True)
        preview = embed.Preview3D(holder)
        preview.pack(fill='both', expand=True)
        self._pump(300)
        preview.set_scene(embed.scene_from_geometry([{'layer': 'M1', 'bbox': [[0, 0], [1, 1]]}]))
        holder.destroy()
        self._pump(400)
        self.assertEqual(self.errors, [])

    def _mapped_preview(self):
        self.root.geometry('480x360')
        preview = embed.Preview3D(self.root)
        preview.pack(fill='both', expand=True)
        self._pump(300)
        if preview.view is None or not preview.view._gl_ready:
            self.skipTest('OpenGL view did not initialise: %s' % preview.reason)
        return preview

    def _scene(self, size):
        polygons = [{'layer': 'M%d' % (1 + i % 3), 'bbox': [[i, 0], [i + 0.6, size]]} for i in range(20)]
        polygons.append({'layer': 'M2', 'points': [[0, 0], [4, 0], [4, 1], [1, 1], [1, 4], [0, 4]]})
        pins = [{'name': 'P%d' % i, 'layer': 'M3', 'bbox': [[i, 0], [i + 0.5, 0.5]]} for i in range(4)]
        layers = embed.layer_stack(['M1', 'M2', 'M3'])
        return embed.scene_from_geometry(polygons, pins=pins, layers=layers)

    def test_small_scene_is_drawable_as_soon_as_it_is_set(self):
        # No idle-time upload: the next frame shows the scene, not an empty grid.
        preview = self._mapped_preview()
        scene = self._scene(5)
        preview.set_scene(scene, immediate=True)
        self.assertIsNone(preview.view._upload_callback)
        width, height, with_scene = preview.view.capture_rgb()
        self.assertGreater(width * height, 1000)
        # Same outline (grid and camera), no geometry.
        preview.set_scene(dict(scene, shapes=[], pins=[]), fit=False, immediate=True)
        unused_width, unused_height, empty = preview.view.capture_rgb()
        self.assertTrue(with_scene != empty, 'the first frame after set_scene shows no geometry')
        self.assertEqual(self.errors, [])

    def test_repeated_scenes_reuse_gl_buffers_and_label_widgets(self):
        preview = self._mapped_preview()
        view = preview.view
        names = (view._rect_buffer, view._triangle_buffer, view._outline_buffer, view._selected_buffer)
        for step in range(12):
            preview.set_scene(self._scene(5 + step * 0.3), immediate=True)
            preview.highlight_pin('P%d' % (step % 4))
            self._pump(20)
        self.assertEqual((view._rect_buffer, view._triangle_buffer, view._outline_buffer, view._selected_buffer), names)
        self.assertLessEqual(len(view._pin_label_widgets), 4)
        children = len(view.winfo_children())
        for step in range(5):
            preview.set_scene(self._scene(6), immediate=True)
            self._pump(20)
        self.assertLessEqual(len(view.winfo_children()), children)
        self.assertEqual(self.errors, [])

    def test_highlight_net_outlines_only_that_net(self):
        preview = self._mapped_preview()
        polygons = [{'layer': 'M1', 'bbox': [[0, 0], [4, 1]], 'net': 'A'},
                    {'layer': 'M2', 'points': [[0, 2], [4, 2], [4, 3], [1, 3], [1, 6], [0, 6]], 'net': 'A'},
                    {'layer': 'M1', 'bbox': [[5, 0], [6, 1]], 'net': 'B'}]
        vias = [{'cut_layer': 'VIA1', 'bbox': [[0.2, 0.2], [0.6, 0.6]], 'net': 'A'}]
        layers = embed.layer_stack(['M1', 'M2'], vias=[('M1', 'M2', 'VIA1')])
        preview.set_scene(embed.scene_from_geometry(polygons, vias=vias, layers=layers), immediate=True)
        view = preview.view
        self.assertTrue(preview.highlight_net('A', focus=True))
        self.assertEqual(view.physical_shape_indices, set([0, 1, 3]))
        self.assertEqual(len(view._net_rects), 2)  # the M1 rectangle and the via
        self.assertEqual(len(view._net_outline_indices), 1)  # the L-shaped polygon
        self.assertTrue(preview.highlight_net('B'))
        self.assertEqual(view.physical_shape_indices, set([2]))
        self.assertFalse(preview.highlight_net('missing'))
        self.assertEqual(view.physical_shape_indices, set([2]))
        self.assertTrue(preview.highlight_net(None))
        self.assertIsNone(view.physical_shape_indices)
        self.assertIsNone(view._net_rects)
        self.assertEqual(self.errors, [])


if __name__ == '__main__':
    unittest.main()
