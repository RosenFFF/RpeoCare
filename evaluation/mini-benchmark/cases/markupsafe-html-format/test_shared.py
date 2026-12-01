import unittest
from subject import format_html


class HtmlValue:
    def __html__(self):
        return "<b>A &amp; B</b>"

    __str__ = __html__


class FormatTests(unittest.TestCase):
    def test_target(self):
        self.assertEqual(format_html(HtmlValue()), "<b>A &amp; B</b>", "MARKUPSAFE_HTML_BOUNDARY")

    def test_normal(self):
        self.assertEqual(format_html("A & B"), "A &amp; B")
