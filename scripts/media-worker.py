"""Galley's fixed Figkit worker. Receives data, never arbitrary Python."""
import json
import sys
from pathlib import Path
from PIL import Image

def main():
    job = json.load(sys.stdin)
    output = Path(job['output'])
    if job['kind'] == 'guide':
        from figkit.cli import example_spec
        from figkit.registry import get_plot
        kinds = ['diagram', 'bar', 'line', 'scatter', 'heatmap']
        guide = {k: {'schema': get_plot(k).to_dict(), 'example': example_spec(k)} for k in kinds}
        guide['animation'] = {
            'description': 'Use animation.frames for GIFs. Each frame independently overrides the base; dictionaries merge and lists replace. Use $ref data to avoid repeating panels. Keep axes limits fixed.',
            'settings': 'fps OR duration (milliseconds, scalar or one per frame); loop=0 repeats, null plays once; size=[width,height]; background=null preserves transparency; colors, dither, optimize, disposal.',
            'limits': '1–16 frames; figure.size 1–16 inches per dimension; animation.size up to 1920×1920 pixels. Inline data only. Galley chooses output paths, formats and DPI.',
            'example': {
                'data': {'scores': [1, 2]},
                'figure': {'size': [6, 4]},
                'panels': [{'type': 'bar', 'params': {'values': {'$ref': 'scores'}, 'labels': ['A', 'B']}, 'axes': {'ylim': [0, 10]}}],
                'animation': {'duration': [200, 200, 800], 'loop': 0, 'frames': [{}, {'data': {'scores': [3, 5]}}, {'data': {'scores': [5, 9]}}]},
            },
        }
        print(json.dumps(guide, default=str))
        return
    if job['kind'] == 'poster':
        with Image.open(job['frames'][0]) as img:
            img.seek(0)
            img.convert('RGBA').save(output, format='PNG')
        print(json.dumps({'files': [str(output)]}))
        return
    if job['kind'] == 'figure':
        import matplotlib
        matplotlib.use('Agg')
        from figkit.spec import render_spec
        spec = job['spec']
        spec['output'] = {'formats': ['gif' if 'animation' in spec else 'png'], 'dpi': 120}
        paths = render_spec(spec, out_path=output)
        print(json.dumps({'files': [str(p) for p in paths]}))
        return
    from figkit import save_gif
    sizes = []
    for path in job['frames']:
        with Image.open(path) as img:
            ratio = min(1, 1200 / img.width, 900 / img.height)
            sizes.append((max(1, round(img.width * ratio)), max(1, round(img.height * ratio))))
    size = (max(w for w, h in sizes), max(h for w, h in sizes))
    target = save_gif(job['frames'], output.with_suffix('.gif'), duration=job.get('duration', 500), loop=0, size=size)
    print(json.dumps({'files': [str(target)]}))

if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
