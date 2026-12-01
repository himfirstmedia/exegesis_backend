"""Convert the Google Doc's mobile HTML export into an overview import file."""

import argparse
import json
import re
from html.parser import HTMLParser
from pathlib import Path


class Document(HTMLParser):
    """Read the document body, retaining headings, lists and table rows."""

    def __init__(self, source):
        super().__init__()
        self.blocks = None
        self.stack = []
        self.feed(source)

    def handle_starttag(self, tag, attrs):
        if self.blocks is None and tag == "div" and "doc-content" in dict(attrs).get("class", "").split():
            self.blocks = []
            self.stack.append((tag, self.blocks))
        elif self.stack:
            children = []
            self.stack[-1][1].append((tag, children))
            if tag not in {"br", "hr", "img", "wbr"}:
                self.stack.append((tag, children))

    def handle_endtag(self, tag):
        for index in range(len(self.stack) - 1, -1, -1):
            if self.stack[index][0] == tag:
                del self.stack[index:]
                break

    def handle_data(self, text):
        if self.stack:
            self.stack[-1][1].append(text)


def plain(node):
    tag, children = node
    if tag == "br":
        return "\n"
    return "".join(child if isinstance(child, str) else plain(child) for child in children)


def text(node):
    return "\n".join(line.strip() for line in plain(node).replace("\xa0", " ").splitlines()).strip()


def elements(node):
    return [child for child in node[1] if isinstance(child, tuple)]


def table_rows(node):
    for child in elements(node):
        if child[0] == "tr":
            yield [text(cell) for cell in elements(child)]
        elif child[0] in {"thead", "tbody", "tfoot"}:
            yield from table_rows(child)


def is_decorative_marker(value):
    return bool(re.fullmatch(r"(?::\s*)?\++|NEW TESTAMENT:", value.strip()))


def prose_lines(node):
    tag = node[0]
    if tag == "table":
        return [" — ".join(cell for cell in row if cell) for row in table_rows(node)]
    if tag in {"ul", "ol"}:
        return [f"• {text(item)}" for item in elements(node) if text(item)]
    value = text(node)
    value = "\n".join(line for line in value.splitlines() if not is_decorative_marker(line)).strip()
    return [value] if value else []


def prose(nodes):
    return "\n\n".join("\n".join(lines) for node in nodes if (lines := prose_lines(node)))


def chapter_sections(nodes, book):
    sections = []
    for node in nodes:
        tag = node[0]
        if tag in {"h3", "h4"}:
            heading = text(node)
            match = re.match(rf"^(?:{re.escape(book)}\s+)?(?:Chapters?\s+)?([\d–—,\- ]+)\s+[—–-]\s+(.+)$", heading)
            chapter_range, title = (match[1].strip(), match[2]) if match else ("", heading)
            sections.append({"range": chapter_range, "title": title, "details": []})
        elif tag == "table":
            if not sections:
                sections.append({"range": "", "title": book, "details": []})
            for row in table_rows(node):
                if row and row[0].lower() not in {"chapter", "chapters", "chapter(s)"}:
                    sections[-1]["details"].append(" — ".join(cell for cell in row if cell))
        elif lines := prose_lines(node):
            if not sections:
                sections.append({"range": "", "title": book, "details": []})
            sections[-1]["details"].extend(lines)
    return sections


def extract_book(book, nodes):
    headings = {
        "Overview": "summary",
        "Background and History": "background",
        "Testament": "testament",
        "Number of Chapters": "chapters",
        "Key Events by Chapter": "structure",
        "Author": "authorDetail",
        "Who The Book Was Written To": "audience",
        "Why Was The Book Written?": "purpose",
        "Key Application for Today": "applications",
    }
    sections = {field: [] for field in headings.values()}
    sections["lessons"] = []
    field = None
    for node in nodes:
        label = text(node)
        if label in headings and node[0] in {"h1", "h2"}:
            field = headings[label]
        elif node[0] == "h1" and label.startswith("What Do We Learn"):
            field = "lessons"
        elif field and label and not is_decorative_marker(label):
            sections[field].append(node)

    chapter_nodes = sections["chapters"]
    chapter_count = int(re.match(r"\d+", text(chapter_nodes[0]))[0])
    testament = sections["testament"]
    background = [prose(sections["background"])]
    if len(testament) > 1:
        background.append("Testament\n\n" + prose(testament[1:]))
    if chapter_nodes:
        background.append("Number of Chapters\n\n" + prose(chapter_nodes))
    application_nodes = sections["applications"]
    applications = [
        text(item) for node in application_nodes if node[0] in {"ol", "ul"}
        for item in elements(node) if text(item)
    ]
    application_note = prose([node for node in application_nodes if node[0] not in {"ol", "ul"}])
    result = {
        "bookName": book,
        "chapters": chapter_count,
        "summary": prose(sections["summary"]),
        "background": "\n\n".join(background),
        "structure": chapter_sections(sections["structure"], book),
        "authorDetail": prose(sections["authorDetail"]),
        "audience": prose(sections["audience"]),
        "purpose": prose(sections["purpose"]),
        "lessons": prose(sections["lessons"]),
        "applications": applications,
    }
    if application_note:
        result["lessons"] += "\n\nApplication reflection\n\n" + application_note
    if not all(result.values()):
        raise ValueError(f"Missing source content in {book}: {[key for key, value in result.items() if not value]}")
    return result


def extract(source):
    document = Document(source)
    if document.blocks is None:
        raise ValueError("Expected the Google Docs mobile HTML document body")
    nodes = elements(("", document.blocks))
    boundaries = [
        index for index, node in enumerate(nodes[:-1])
        if node[0] in {"h1", "h2", "p"} and nodes[index + 1][0] == "h2"
        and re.fullmatch(r"The .+ Book of the Bible", text(nodes[index + 1]), re.IGNORECASE)
    ]
    return [
        extract_book(text(nodes[start]).splitlines()[-1], nodes[start + 2:end])
        for start, end in zip(boundaries, boundaries[1:] + [len(nodes)])
    ]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("html", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    books = extract(args.html.read_text(encoding="utf-8"))
    if len(books) != 66:
        raise SystemExit(f"Expected 66 books, found {len(books)}")
    args.output.write_text(json.dumps(books, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
