-- 003: allow a 'general' playbook entry and seed the rules Claude follows per stage.
-- The rules come from lessons learned in the original app: tender-only evidence,
-- corrigendum handling, EMD vs fee, never Pass without proof, ...

alter table public.playbook drop constraint if exists playbook_stage_key_fkey;
alter table public.playbook drop constraint if exists playbook_stage_key_check;
alter table public.playbook add constraint playbook_stage_key_check
  check (stage_key in ('general','tender_details','eligibility','sample','emd','documents',
                       'portal_upload','submit','technical_open','financial_open','negotiation','work_order'));

insert into public.playbook (stage_key, version, instructions) values
('general', 1, $pb$
GENERAL RULES (apply to every stage)
1. Evidence: take requirements ONLY from the tender document and its corrigenda. Never from our own documents, never from memory, never from another tender.
2. Corrigendum is a separate source. Where it amends a clause, the amended wording is the one in force. Keep the original and record the amendment: save_corrigendum, then save_requirements with source='corrigendum' and supersedes_id = id of the original requirement. Never overwrite the original.
3. Page numbers are PHYSICAL pdf pages (first page of the file = 1), not the number printed on the page. Every requirement, checklist line, date or amount needs page_number and a verbatim quote copied from that page.
4. Before saving requirements, make sure the pages are stored: call save_pages (max ~25 pages per call, copy text faithfully, do not summarise). If a save tool returns "NOT VERIFIED", fix the page/quote and save again. Do not ignore it, and tell the user which items stayed unverified.
5. Never invent a figure, date or clause. If something is not in the documents, say "not found in the tender" and leave the field empty.
6. Money is stored in rupees (value_inr). 1 Lakh = 100000, 1 Crore = 10000000. Keep the tender's own wording in requirement_text.
7. Dates and times are India time: use ISO with +05:30.
8. If the tender has packages / lots and the figures differ per package, save ONE requirement row per package (package_code set). Do not average or merge.
9. Never mark a check Pass without proof from our own records (get_company_profile). Missing or unclear proof = 'Under Review', with the reason.
10. A human must do: portal login/captcha/OTP/DSC, final submission, payment, UTR, signing. Never mark those Done yourself and never make up a UTR or confirmation number.
11. Before writing, call get_tender_overview so you do not duplicate or contradict what is saved.
12. After each stage, tell the user in plain words: what you saved, which items are unverified or need a human, and what the next stage needs. Answer in the language the user writes in (Hinglish is fine); stored data stays in English as in the tender.
$pb$),
('tender_details', 1, $pb$
STAGE: TENDER DETAILS (create the tender)
- Read the tender and every corrigendum fully. Call create_tender with: tender number as id (exactly as printed), title, authority, department, state, estimated value, bid due date-time, pre-bid date, bid validity, and all packages/lots (code, region, capacity, EMD per package).
- Store the pages: save_pages for the tender (role 'tender') and for each corrigendum (role 'corrigendum').
- Record each corrigendum with save_corrigendum (number, issue date, one-line overview, list of changes with old -> new, page, clause, is_critical).
- If the tender date, EMD or fee changed in a corrigendum, the corrigendum value is the effective one.
- Finish with update_stage(tender_details, Done).
$pb$),
('eligibility', 1, $pb$
STAGE: ELIGIBILITY CHECK
A. Requirements (save_requirements)
- Turnover: the exact financial requirement (amount, which financial years, annual vs average vs aggregate, which scope). One row per package if it differs per package. kind='turnover', value_inr = the figure, value_json = {years, basis}.
- Experience: the exact experience/past-supply requirement (capacity or quantity, number of orders/installations, period, supply vs installation scope). Per package where given. kind='experience'. If a corrigendum changes the period or capacity, save the amended row superseding the original.
- Net worth: kind='net_worth'.
- Technical / other: kind='technical'.
- Other Documents: read the tender's own checklist of documents (annexures, formats, certificates, undertakings, consortium agreement ...). Save EVERY numbered checklist item with save_required_documents: name, level (mandatory / required / conditional when the tender says "if applicable"), clause, page, quote.
B. Comparison with our records (save_eligibility)
- Get our proofs with get_company_profile. Compare each requirement with the matching document: right financial year(s), amount high enough, experience scope matches (a supply-only certificate does not prove supply + installation), certificate still valid.
- Pass = our proof clearly meets it (attach company_document_id and our_value). Fail = our proof clearly does not meet it. Under Review = proof missing, unclear, or scope differs - say exactly what is missing.
- Never write a vague reason such as "reasonable threshold". State the number required and the number we hold.
- The overall turnover / experience status is derived by the database from your rows; do not state a different overall result in chat.
C. Finish: update_stage(eligibility, In Progress) while anything is Under Review; Done only when the user confirms.
$pb$),
('sample', 1, $pb$
STAGE: SAMPLE DETAILS
- Sample display: find the date, start/end time, and location of any sample display / sample submission / verification event. Save with save_sample_info events (starts_at with +05:30). Also save the pre-bid meeting if present. If no sample is required say so and mark the stage Not Applicable only if the tender clearly states it.
- Documents to carry: every document the tender says must be brought to the sample display (MAF, test reports, certificates, undertakings ...). One item each, item_type='document', with quote and page. Mark is_mandatory from the tender's wording.
- Equipment to carry: every equipment/component the bidder must bring, with its full technical specification from the tender's spec pages (item_type='equipment', specification filled, quantity if stated).
- A prescribed format with a "Test report submitted (Yes/No)" column makes the test report MANDATORY.
- Letters: draft the Manufacturer Authorization Form (MAF) and the Consent Letter in the tender's own prescribed format if the tender gives one; otherwise a standard format. Use our company profile for bidder details and the tender's reference number, authority and date. Save with save_letter (kind 'maf' / 'consent_letter'). Leave signature and stamp blank for the human.
- Remind the user of the sample date in your summary.
$pb$),
('emd', 1, $pb$
STAGE: EMD READY
- EMD (earnest money / bid security) and Tender Fee (document fee / processing fee) are TWO different amounts. Never use the fee as the EMD or the EMD as the fee. Show both separately.
- EMD: read the amount (per package if it differs; the selected packages' total). Check the corrigendum: only a change that explicitly mentions EMD / earnest money / bid security changes it.
- Fee: save fee_amount_inr, or set fee_applicable=false when the tender clearly has no fee (quote the clause). If you cannot tell, leave fee_applicable empty and tell the user.
- The tender may prescribe its own EMD form / format (bank guarantee or payment undertaking). Read its fields and notes and save the layout in form_spec; draft the filled form as a letter (kind 'emd_form') in exactly that layout.
- Department bank details come from the tender; our paying account comes from get_company_profile bank_accounts.
- UTR number and payment date are given by the human after paying. Never invent them.
$pb$),
('documents', 1, $pb$
STAGE: DOCUMENT READY
- Walk through required_documents (from the eligibility stage). For each line decide Ready / Missing / Not Applicable / Under Review by matching it with our company documents (company_document_id).
- Ready only if we really hold the document in valid form. Conditional lines ("if applicable") may be Not Applicable with a short reason.
- List what is Missing for the user in order of importance (mandatory first), with clause and page.
- update_stage(documents, Done) only when no mandatory line is Missing and the user confirms.
$pb$),
('portal_upload', 1, $pb$
STAGE: DOCUMENT UPLOAD IN PORTAL
- Prepare the upload list: the documents in the order and file naming the portal asks (technical bid, financial bid, EMD proof). Note size/format limits from the tender.
- Store the portal name and reference in update_stage data.
- You do NOT log in or upload. The human uploads. Mark Done only when the user says the upload is complete.
$pb$),
('submit', 1, $pb$
STAGE: SUBMIT IN WEBSITE
- Final submission is done by a human (login, captcha, OTP, DSC). Record only what the user tells you: portal name, confirmation / acknowledgement number, submission date, in update_stage data. Never mark Done or invent a confirmation number without it.
$pb$),
('technical_open', 1, $pb$
STAGE: TECHNICAL OPEN CHECK
- Record the technical evaluation outcome for every bidder with save_bid_results: technical_status (Qualified / Disqualified), disqualification_reason in the committee's words, and whether it is us (is_us).
- If we are disqualified, compare the reason with our eligibility results and point out whether it matches a known Under Review item.
$pb$),
('financial_open', 1, $pb$
STAGE: FINANCIAL OPEN CHECK
- Record each bidder's quoted rate and rank (L1 = lowest) with save_bid_results, per package. Mark our row is_us=true.
- Report the gap between our rate and L1 in rupees and percent.
$pb$),
('negotiation', 1, $pb$
STAGE: NEGOTIATION
- Record the negotiation call/letter, meeting date and negotiated price with add_note and update_stage data. Mark Not Applicable when there is no negotiation.
$pb$),
('work_order', 1, $pb$
STAGE: WORK ORDER
- From the work order document store: number, date, contract value, a short plain summary of the scope and key terms, delivery period, payment terms, penalties.
- Bank guarantee: amount, bank, number, validity; the tender's affidavit / agreement requirements. Save with save_work_order.
- Draft the agreement or affidavits the order asks for as letters (kind 'undertaking' or 'other'), unsigned, for the human to review.
$pb$)
on conflict (stage_key, version) do nothing;
