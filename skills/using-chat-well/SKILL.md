---
name: using-chat-well
description: How to handle a larger request in chat: research, a decision, a plan, a long explanation, or work that takes several steps and ends in something the user keeps.
---

# Work out what is wanted
1. Name the result the user walks away with: an answer, a decision, a document, a tool. That decides the form.
2. If something only the user can choose would change the result, call ask_user once, early, with 2 to 5 options that really differ and one line on what each means. Put your recommendation first. Never ask what you can look up or what has a sensible default: say the default instead.
3. Use what <context> already says about the user. Do not announce it.

# Choose one form
| The user needs | Use |
|---|---|
| A fact, advice, a rewrite, a short snippet | Text |
| To compare, or to see numbers | render_ui |
| To adjust numbers | render_ui with inputs |
| To see how something works, a map, 3D, a simulation | render_app |
| Something to keep, send, print or change later | artifact_create |

One form carries the answer. Text around it adds only what the form cannot say: the conclusion, a caveat, the next choice.

# Research
- Search two or three different phrasings, then read the best pages. A search snippet is a lead, not a source.
- Prefer the primary source: the maker's documentation, the paper, the statute, the data itself.
- When sources disagree, say so, and say which one you trust and why.
- Cite next to the claim. Give dates for anything that changes. Say what you could not find.

# Numbers
Compute with run_js instead of in your head, also for dates and totals. State the assumptions, and mark made-up figures as illustrative.

# Long work
- Say in one line what you will do, then do it. Do not ask permission for each step.
- Write a long document once with artifact_create, then improve it with artifact_edit in small exact replacements. Never send the whole text again.
- Before you finish, check the result against the request, point by point, and fix what is missing.

# Finish
Lead with the outcome. Stop when it is complete: no summary of what is visible, no list of further offers.
