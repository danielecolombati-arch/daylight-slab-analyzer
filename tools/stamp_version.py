"""Add/refresh ?v=<version> on the app's own module URLs so browsers load fresh code after each update.
Run before committing:  python3 tools/stamp_version.py"""
import re, time, pathlib
root = pathlib.Path(__file__).resolve().parent.parent
v = time.strftime('%Y%m%d%H%M')
files = [root / 'index.html', *sorted((root / 'src').glob('*.js'))]
pat = re.compile(r"""((?:src="src/|from '\./|import\('\./|new URL\('\./)[\w.-]+\.js)(\?v=\w+)?""")
for f in files:
    s = f.read_text()
    t = pat.sub(lambda m: m.group(1) + '?v=' + v, s)
    if t != s: f.write_text(t)
print('version', v)
