# stephens.page

Source for [stephens.page](https://stephens.page), my professional website:
resume, portfolio, and interactive technical blog, with links to the
[architecture decision collection](https://adr.stephens.page/).

Formerly two repos (`portfolio` and `resume`); both now live here so one
document tree matches the live site.

The site is static-first: most pages are hand-authored HTML, CSS, and JavaScript
served directly by Apache. Individual articles can bring the real tools needed
to prove their argument - including Mermaid, Graphviz, React Flow, XState,
Pyodide, Rust/WebAssembly, native Python and Rust services, and generated
simulation artifacts. The main site stays small; the technical posts are allowed
to be executable.

## What lives here

- **Professional profile** - background, experience, technical focus, and ways
  to connect.
- **Resume** - print-oriented HTML resume under `/resume/`. The Markdown and PDF
  downloads are projections of that page.
- **Portfolio and applications** - selected software, experiments, screenshots,
  and project writeups.
- **Technical blog** - teaching-first engineering posts with live figures,
  runnable models, visualizations, sources, and quizzes.
- **Decision records** - published at [adr.stephens.page](https://adr.stephens.page/)
  from the [infrastructure-patterns](https://github.com/JacobStephens2/infrastructure-patterns)
  repository, with search and topic filters.
- **Agent-oriented artifacts** - canonical blog posts include an `agents.md`
  companion with operational rules, schemas, verified numbers, checklists, and
  self-tests that do not require a browser.

## Selected interactive posts

### [The Diagram Is Not the Model](https://stephens.page/blog/the-diagram-is-not-the-model/)

One canonical process model projected through real Mermaid, D2, Graphviz,
React Flow, and XState renderers, followed by a discrete-event simulation and a
quiz.

### [The Animation Is a Replay](https://stephens.page/blog/the-animation-is-a-replay/)

One software-factory model executed through TypeScript, Rust in WebAssembly and
native x86-64, SimScript, and SimPy on native CPython and Pyodide. Every engine
emits one event-log schema; one renderer replays them all. The post also runs
salabim and Pillow in the browser to generate a genuine animation.

## Repository map

| Path | Purpose |
|---|---|
| [`index.html`](https://stephens.page/) | Main professional landing page |
| [`about.html`](https://stephens.page/about) | Background, experience, and technical profile |
| [`portfolio.html`](https://stephens.page/portfolio) | Selected projects and case studies |
| [`resume/`](https://stephens.page/resume/) | Resume page. Markdown and PDF downloads are projections of it |
| [`apps.html`](https://stephens.page/apps) | Software and application index |
| [`blog/`](https://stephens.page/blog/) | Canonical human posts and their agent-oriented companions |
| [Architecture decisions](https://adr.stephens.page/) | Current collection, maintained in infrastructure-patterns |
| `screenshots/` | Portfolio and project imagery |
| [`theme.css`](https://stephens.page/theme.css), [`theme.js`](https://stephens.page/theme.js) | Shared light/dark theme and persistent theme control |
| [`contact.html`](https://stephens.page/contact), `contact-submit.php` | Contact page and server-side form handler |
| `private/resume_projections.php` | Projects the resume page to Markdown and PDF on request |
| `private/check_resume.php` | Resume check: word parity, the two-page budget, and relative inputs |
| `private/check_theme_toggle.js` | Headless Playwright check of theme toggle placement and the theme cycle |
| `private/check_dossier.js` | Profile layout, typography, hiring links, and candidate footer assertions, using the theme check's browser/server |
| `.htaccess` | Apache routing, redirects, and content-type configuration |

`resume.stephens.page` should redirect to `https://stephens.page/resume/` so old
links keep working after the resume was folded into this tree.

The old `decisions/` HTML mirror has been removed. Permanent redirects on the
server preserve `/decisions/` and individual record URLs; their configuration
lives in [infrastructure-patterns/ops/apache/legacy-decisions.conf](https://github.com/JacobStephens2/infrastructure-patterns/blob/main/ops/apache/legacy-decisions.conf).

## Architecture

- Apache serves the static site and extensionless routes.
- The shared theme follows the system preference until a visitor explicitly
  chooses light or dark; the choice is stored under `localStorage.theme`.
- Heavy browser runtimes are loaded only after a reader opts in.
- Interactive figures keep a useful fallback when a CDN or rendering service is
  unavailable.
- A small number of post-specific APIs run behind Apache reverse proxies. Their
  source and deployment files live beside the post they support.
- The deployed document tree is intentionally close to the repository tree:
  inspect the page source and you are looking at the implementation.
- Run `php private/check_resume.php` on the droplet before merging any resume
  change. The droplet is where production renders, and its page count is the
  one that counts.

## Local preview

For the static pages:

```bash
python3 -m http.server 8000
```

Then open [http://localhost:8000](http://localhost:8000).

This preview does not reproduce Apache rewrites, PHP form handling, or
post-specific native API services. Service setup instructions live with the
relevant post, for example
[`blog/the-animation-is-a-replay/server/`](blog/the-animation-is-a-replay/server/).

After installing the Playwright dependencies below, run `node private/check_theme_toggle.js`
for the offline theme and profile checks. Use `node private/check_theme_toggle.js --dossier`
to check only the professional profile. Add `--webfonts` to load the production Google
Fonts and verify their layout, including the Outcomes and Current work headings at
desktop widths from 740 to 1280px in a 900px-high viewport. Font checks require network
access; the default check also covers the fallback fonts offline.

### Continuous integration

`.github/workflows/ci.yml` runs on every pull request and push to `main`, using
the runner's own PHP CLI, Python 3, and Node:

```bash
git ls-files -z -- '*.php' | xargs -0 -n1 php -l
for suite in tests/test_*.php; do php "$suite"; done
python3 -m unittest discover --start-directory tests --pattern 'test_*.py'
node --test tests/test_offline_support.cjs
(cd blog/from-machine-code-to-ai-the-same-hello-world/server && python3 -m unittest test_execute)
```

`private/test_resume_projections.php` and `private/check_resume.php` need
Chrome and run on the droplet; the Playwright checks above run by hand.

### Social preview images

Each Social preview is a 1200 × 630 screenshot under its page's `media/`
directory, named `og-<sha256-prefix>.jpg`. About and Contact share the root
`media/` directory and use `og-about-<sha256-prefix>.jpg` and
`og-contact-<sha256-prefix>.jpg`.

To publish a new post, add its card to the `notes-list` in `blog/index.html`.
If its HTML is new and unstaged, run `git add -N -- blog/<slug>/index.html` so
the preview commands can find it. The capture command adds the first image tags
and JPEG. Run the same commands to refresh previews after a visual change.

```bash
npm ci --prefix private
cd private && npx playwright install chromium && cd ..
node private/og_previews.js --capture
node private/og_previews.js
```

Capture and check cover Home, About, Contact, the blog index, and posts listed
there. An unlisted blog page joins when it references its own Social preview or
has a tracked JPEG in its Social preview location. Capture serves the checkout
on loopback and waits for webfonts and visible images in light-theme Chromium.
It publishes the JPEG before updating both image tags and removes prior
page-owned previews once no page refers to them. Review and include the updated
HTML and JPEGs when committing. Apache caches each JPEG URL as immutable for a
year, so each changed image needs a new URL.

Capture needs network access for fonts. The check runs offline and verifies the
page-owned URLs and large-image Twitter card, HTTP status, JPEG type, fingerprints,
dimensions, and retired palette colors. Run the command-level fixture tests
without Chromium with `node --test tests/test_social_previews.cjs` after `npm ci`.

## Content conventions

- A human blog post lives at `blog/<slug>/index.html`.
- Its required agent-oriented version lives at `blog/<slug>/agents.md` and is
  served as `text/markdown`.
- Figures run the genuine renderer or library whenever practical and state
  their execution path in the caption.
- Published posts include sources, provenance, graceful fallbacks, and
  headless-browser verification.
- Shared behavior belongs in the root theme files; article-specific behavior
  stays with the article.

## License

[MIT](LICENSE)
