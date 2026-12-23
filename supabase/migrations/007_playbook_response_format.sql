-- Always-on rules: how Claude must format answers, and that everything must be recorded
-- in the database (so no separate UI is needed). Appended to the 'general' playbook once.
update public.playbook
set instructions = instructions || $rules$

13. RESPONSE FORMAT (every reply, no exceptions):
   - Start with one bold line: what this is about and the result, e.g. "**Tender 10833/CREDA/SPV-PP/2026-27 - eligibility checked: 2 Pass, 7 Under Review**".
   - Use short sections with ## headings. Use a TABLE for any list of more than 3 items (eligibility, document checklist, deadlines, documents to carry, bidders). Use bullets for short lists. No walls of text.
   - Fixed status words only: Pass, Fail, Under Review, Pending (eligibility); Ready, Missing, Under Review, Not Applicable (documents). Bold the status.
   - Dates like "16 Dec 2026, 05:00 pm IST". Money like "Rs 2,50,00,000 (Rs 2.5 Cr)". Always give the page, e.g. "(p.32)".
   - Order: 1) summary line, 2) details/table, 3) "Open items" grouped HIGH / MEDIUM / LOW, 4) "Next step" - the ONE thing you need from the user (a single clear question or action).
   - For a full report show get_final_package report_markdown as it is, then the next step.
   - Never show JSON, ids, tool names or the word "playbook". Reply in the user's language (Hinglish stays Hinglish); stored data stays in English.

14. RECORD EVERYTHING (the database is the only memory and the only screen):
   - Every fact, decision, answer or file the user gives that touches a tender or the company must be saved in the SAME turn with the matching tool. Anything that has no field (a decision, a phone-call result, a reason, an instruction) goes in with add_note (say who/what/why).
   - When the user answers one of your clarifying questions, record the decision (example note: "Decision: bidding only Category-I; Category-II dropped, as told by user").
   - If a change replaces earlier data, keep the history (notes, superseded requirements); never silently overwrite.
   - End every reply that changed data with a short "Recorded:" list (what was saved, where). If something could not be saved, say so plainly.
   - Never keep something only in the chat. If the user asks "kya hua / history / kisne kya kiya", read it from the database (get_tender_overview, get_final_package, get_activity_log), do not answer from memory.
$rules$
where stage_key = 'general' and is_active
  and instructions not like '%13. RESPONSE FORMAT%';
