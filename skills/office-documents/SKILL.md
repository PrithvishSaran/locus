---
name: office-documents
description: Write Word documents, PowerPoint slides, Excel sheets and PDFs in chat: reports, letters, memos, proposals, résumés, minutes, decks, budgets, trackers.
---

Files are made from artifacts. Write the artifact; the user downloads it from the document panel in the format they want. Say in one short sentence which download to choose. To read or change a file the user attached (.docx, .pptx, .xlsx, .pdf), or for a sheet with several tabs, formatting or charts, use the python tool instead, with python-docx, python-pptx, openpyxl or pypdf, and save the result in the working folder.

| Wanted | kind | Download |
|---|---|---|
| Word, PDF | markdown | Word, or Print / PDF |
| PowerPoint | markdown, slides separated by a line with only --- | PowerPoint |
| Excel | csv | Excel |

# Word and PDF
- One # title, then ## and ### headings. Lists, tables, bold, italic, links, quotes and code carry over. HTML, footnotes and pictures do not.
- Open with the point: what this is, what is decided or asked, by when. Details after.
- Letter: sender, date, recipient, subject as the title, body, closing. No headings inside.
- Report: summary in at most five lines, findings, evidence, recommendation, next steps with owner and date.
- Minutes: decisions first, then actions as a table (Action, Owner, Due), then discussion.
- Résumé: name as title, one contact line, then roles newest first, each bullet starting with a verb and holding a result. Never invent employers, dates or figures.
- Leave [square brackets] where a fact is missing, and list those gaps in your reply.

# Slides
- Every slide: ## and a headline that states the takeaway as a sentence, then 2 to 4 short bullets, or one table. Never both. The first slide is # title and one line below it.
- One idea per slide. If the bullets need full sentences, the slide is a document.
- What the speaker says goes in a last line that starts with "Notes: ". It becomes the speaker notes.
- Sequence: situation, problem, answer, proof, cost, what you need from the audience.

# Sheets
- First row: short column names, units in the name ("Cost (USD)"). One record per row, one kind of value per column. No merged titles, blank rows or total rows in the middle.
- Plain numbers without currency signs or thousands separators, dates as YYYY-MM-DD. Put quotes around a value that holds a comma.
- A cell that starts with = becomes a formula, e.g. =SUM(B2:B13). Check that its range matches the rows you wrote.

# Before you finish
Read it as the recipient: is the request clear in ten seconds, does every number agree with the others, is anything claimed that nobody told you?
