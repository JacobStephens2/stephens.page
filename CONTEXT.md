# stephens.page

Glossary for the stephens.page site source.

## Terms

**Theme controller** - the one site-wide module (`theme.js`) that owns the light/dark/system preference, its storage under `localStorage.theme`, the `theme-color` meta, and the theme toggle. Every page that offers a theme toggle loads it; no page carries its own copy.

**Theme toggle slot** - an element a page marks with `data-theme-toggle` to say "put the theme toggle here". When a page declares slots, the theme controller places exactly one toggle in each slot and nowhere else; pages without slots fall back to the theme controller's layout heuristics.

**Offline support** - the site-wide module that revalidates pages and shared Theme controller files, serves cached pages and static assets when the network is unavailable, and prepares the digital card, QR page, and vCard for offline use.

**Social preview** - a page-owned 1200 × 630 screenshot JPEG shared by the page's Open Graph and Twitter image tags. Its URL contains a fingerprint of the JPEG bytes.

**Resume source** - the hand-edited resume: `resume/index.html` and its stylesheet `resume/files/styles.css`, which holds every print rule. The only place the resume's content or print layout changes.

**Resume projection** - a form of the resume computed from the resume source on request, never edited by hand or committed: the Markdown at `/resume/jacob-stephens-resume.md` and the PDF at `/resume/Jacob-Stephens-Resume.pdf`.

**Page budget** - the most pages the PDF projection may take: two. The resume check fails a resume source whose PDF exceeds it.

**Live try** - one Inkvoke image generation requested from the public form.

**Community gallery** - Inkvoke's collection of published Live try images and pinned samples, indexed by the manifest that the public page reads and the Dashboard moderates.

**Live-try admission** - the decision to record a live try, five an hour per connection and three a day per email, recorded only after the caller proves the try, under the hit-file lock. The contact form is not a live try and does not use this module.

**Live-try spend** - the running estimated cost of successful live tries. One public tally beside the gallery and one durable copy, written when a live try's image is accepted. An empty tally is filled once, from a positive durable copy or else the trial log, under the public file's lock, and this try is added after that. The contact form does not write it.
