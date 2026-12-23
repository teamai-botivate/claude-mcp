# AGENT_SETUP.md — Claude ke liye setup checklist

Tum (Claude) is repo ko ek client ke liye setup kar rahe ho. User business person hai, developer nahi. User ki bhasha me, chhote simple steps me baat karo. Pehle [CLIENT_SETUP.md](CLIENT_SETUP.md) padho, phir ye checklist follow karo.

## Niyam
- Jo tum khud kar sakte ho (shell commands, files padhna, SQL chalana), wo khud karo. Jo sirf user kar sakta hai (browser login, account me click, org owner se permission), wo **ek time par ek step** batao, aur user "ho gaya" bole tab aage badho.
- **Secret / API key / service-role key / database password kabhi chat me print mat karo.** Secret ko file me ya environment variable me rakho, user ko sirf "ban gaya" batao. Agar user ko secret dikhana zaroori ho to bolo ki wo khud password manager me save kare.
- Kuch bhi delete / overwrite karne se pehle poochho. Sirf **naye, khaali** Supabase project me kaam karo; agar user ke paas purane projects dikhen to confirm karo ki kaunsa project use karna hai.
- Har step ke baad verify karo (neeche "Check" likha hai). Fail ho to error padho, sudhaar ke baad dobara karo.
- Migrations ka order badalna mat: 001, 002, 003, 004, 005, 006, 007.

## Checklist

### 0. Tools check
- [ ] `node --version` aur `supabase --version` chalao. Supabase CLI na ho to `npm i -g supabase` batao/chalao.
- [ ] `claude --version` (Claude Code) ya user claude.ai use kar raha hai? Poochho: "Claude Code se chalana hai ya claude.ai chat se?"

### 1. Supabase project
- [ ] User se poochho: naya project bana liya? Nahi to batao: supabase.com/dashboard → New project → naam `tender-claude`, region Mumbai. Database password user khud save kare.
- [ ] Project **Reference ID** maango (ye secret nahi hai). `<REF>` ke naam se use karo.
- [ ] `supabase login` (user browser me allow karega) → `supabase link --project-ref <REF>`.
- Check: `supabase projects list` me project dikhe.

### 2. Database (migrations)
- [ ] `supabase/migrations/` ki 7 files ko order me chalao. Tareeka (dono me se koi):
  - Supabase MCP connector ho to `apply_migration`; ya
  - `supabase db push`; ya
  - User ko SQL Editor me ek-ek file paste karne ko batao.
- Check: tables `tenders`, `company_profile`, `playbook`, `eligibility_results`, `upload_requests` maujood hon; `playbook` me 12 rows (general + 11 stages); storage bucket `tender-files` private ho; saari tables par RLS ON ho.

### 3. Secret
- [ ] 40-character random alphanumeric secret banao (shell me), `supabase secrets set MCP_SECRET=<secret>` chalao. Secret print mat karo.
- [ ] Secret ko sirf local protected jagah rakho (jaise user ke password manager ya `.env` jo git-ignored ho). Repo me mat likho.

### 4. Server deploy
- [ ] `supabase functions deploy tender-mcp --no-verify-jwt` (repo root se, ya `--project-ref <REF>` ke saath).
- Check: `https://<REF>.supabase.co/functions/v1/tender-mcp/health` → `{"ok":true}`.
- Check: MCP `initialize` aur `tools/list` chalao — 31 tools dikhne chahiye (get_playbook ... get_activity_log, update_sample_items, request_file_upload, get_file_link).

### 5. Claude ko connect karo
MCP URL: `https://<REF>.supabase.co/functions/v1/tender-mcp/<SECRET>/mcp` (user ko mat dikhao; seedha command me use karo).
- Claude Code: `claude mcp add --transport http --scope user tender-fms "<URL>"` → `claude mcp list` me Connected.
- claude.ai: org **owner** ko Settings → Connectors → Add custom connector (Name `Tender FMS`, URL upar wala). User ko URL secure tareeke se de (password manager). Fir Project me connector ON karo aur Project instructions me ye daalo:
  > Tum hamari company ke tender assistant ho. Tender-fms tools se kaam karo. User jis bhasha me bole usi me jawab do, aur shak ho to pehle ek chhota sawaal pooch lo.
- [ ] User ko naya chat/session kholne ko bolo (purane me naye tools load nahi hote).
- Check: naye session me `get_dashboard` call hota hai (khaali list theek hai).

### 6. Company data
User se ek-ek karke poochho aur `set_company_profile`, `add_bank_account`, `add_company_document` se save karo:
- Company: naam, PAN, GST, CIN, address, authorised signatory + designation, email, phone.
- Bank account (EMD ke liye).
- Proof documents: turnover certificates (har FY), net worth certificate, audited balance sheet, ITR, experience / completion certificates (scope: supply only ya supply+installation), test reports, ISO, MSME, power of attorney, GST/PAN, etc.
- Har document ki asli file ke liye `request_file_upload` se link lo aur user ko batao: "is link ko browser me kholo aur file chuno".
- Letterhead, logo, signature, stamp bhi isi tarah (`purpose` = letterhead / logo / signature / stamp).
- Kabhi figures guess mat karo; sirf wahi jo user ne bataya ya certificate me likha hai.

### 7. Pehla tender (demo)
- [ ] User se tender PDF (aur corrigendum) maango. Normal flow chalao: create tender → page text save → requirements → corrigendum changes → eligibility → checklist → sample → EMD.
- [ ] End me `get_final_package` dikhao aur action items samjhao.
- [ ] User ko batao ki ab wo kaise bole ("Kya pending hai?", "Poori report do", etc.).

### 8. Security wrap-up
- [ ] Health check URL me secret na dikhe; `claude mcp list` output me secret mat dikhao.
- [ ] User ko yaad dilao: secret kisi ke saath share mat karo; badalna ho to `supabase secrets set MCP_SECRET=<naya>` aur connector URL update.
- [ ] Bucket private hai, koi public policy nahi.

## Agar kuch fail ho
- `supabase functions deploy` atke → `--use-api` flag try karo, ya Docker band ho to bhi chalta hai.
- Health 404 → secret 24 char se chhota ya set nahi hua.
- Tool list purani → function dobara deploy karo, naya session kholo.
- claude.ai me "Add custom connector" disabled → org owner chahiye, ya Claude Code route lo.
