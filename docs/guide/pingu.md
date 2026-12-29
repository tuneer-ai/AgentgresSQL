# Pingu

Pingu is a general-purpose agent that comes with Studio. It's built only from Agentgres tools, policies and options, so everything it does is checked and recorded like any agent's, and you can read and change all of it.

**Install it:** Studio → **Templates → Pingu → Import**, choosing one of your models. Then ask it anything on the home page. From code: `setupSuper(client)` from `examples/super.ts`.

Every agent in your workspace introduces itself as Pingu; the agent's own name is its role ("Pingu, working as app_builder").

## What it can do

| Ask it to | How |
|---|---|
| Work with files you attach | Attachments go to `uploads/`, and their text (a PDF's, Word or PowerPoint file's too) comes with your message, so a question about a document is answered in one step |
| Make documents, spreadsheets, slides, charts | Python in a sandbox, with the file libraries; what it delivers goes to `outputs/` and shows as cards in the chat (the files its answer names first); its working files go to `work/`, out of the way |
| Look at screenshots and images | `view_image` sends the picture itself to the model |
| Search the web and read pages | SearXNG (self-hosted, no key) and a page fetch limited to public `https://` addresses |
| Use Gmail, Google Drive, Calendar, Outlook, Teams, SharePoint, Notion, GitHub, Linear, Jira, Stripe… | Whatever you've connected on the **Connections** page. Pingu always has every connection |
| Remember things | Facts about the work (shared), about you (yours), or for your team; it recalls them later |
| Know who you are | What you tell it about yourself is kept as yours and shown at the start of your tasks |
| Find earlier conversations | Searches your own past chats |
| Build apps | Pingu hands app work to `app_builder`, which ships with it: screens and records over your data (the build-app skill), and apps over your connections (the build-ui skill). It builds as you, and the app shows in the conversation. To change an app, describe it ("my Jira board", "the app from yesterday"): app_builder starts with your apps and where each was made, and can search your other conversations. See [Let Pingu build an app](../cookbook/let-pingu-build-an-app.md) |
| Reuse its own work | Writes a tool, skill or agent when a task will recur, for every agent to reuse |

## How it works

- **The fastest path to a good result.** Pingu answers directly when it can, uses what's already in the conversation, its files and memory before looking things up, and makes independent calls together. It does a whole job in one Python run rather than many, and edits files in place. It doesn't add drafts or copies nobody asked for, and it stops as soon as the request is met.
- **One review pass.** Before answering with something it made (a document, a file, an analysis, code, an app), Pingu checks it once against the request: it does what was asked, the facts and numbers are right, nothing is missing. It fixes what it finds in place, then answers. Quick answers skip the review.
- **Next steps.** Every answer ends with one to three suggestions for what to do next, such as "Turn this into a 10-slide deck". In Studio they appear as buttons under the latest answer; click one to send it.

## Its limits

Policies keep it safe by default: web fetches only reach public addresses, searches return at most 10 results, files it writes are capped, personal data and secrets stay out of memory, and a task costs at most $2 (change it with `ALTER AGENT super_agent SET BUDGET 5`, or **Change** on its page in Igloo; updating Pingu keeps your value). A conversation's files can total 10 GB (larger files go to the file store: a folder or S3).

## Tips

- **Attach, then ask.** "Make a summary deck from this report" works on the attached file directly. A result that fits in the chat ("write interview questions from this job description") comes straight back as the answer, without a document workflow; ask for a file if you want one.
- **Say what you want back.** "As a Word document", "as a chart", "in a table".
- **Connected services are used when you name them.** "What's open in Linear for the auth team?"
- **Approvals still apply.** If a policy needs a person, the chat shows an approval card.

Change its personality or rules: its instructions are `SUPER_INSTRUCTIONS` in `examples/super.ts`, and its policies are ordinary policies (Studio → Policies).
