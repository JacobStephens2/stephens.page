"""Check that the migrated graphic design posts expose their Markdown companions."""

from pathlib import Path
import unittest


BLOG = Path(__file__).resolve().parents[1] / "blog"
POSTS = (
    "converting-my-book-of-the-churchs-year-into-a-coloring-book",
    "corsage-removal-with-photoshop",
    "let-it-grow-banner",
    "montgomery-school-map",
)


class GraphicDesignPosts(unittest.TestCase):
    def test_agent_companions(self):
        for slug in POSTS:
            with self.subTest(slug=slug):
                post = BLOG / slug
                url = f"/blog/{slug}/"
                html = (post / "index.html").read_text()
                companion = (post / "agents.md").read_text()
                self.assertIn(f"canonical_human_version: https://stephens.page{url}", companion)
                self.assertIn(f'type="text/markdown" href="{url}agents.md"', html)
                self.assertIn(f'<a href="{url}agents.md">', html)
