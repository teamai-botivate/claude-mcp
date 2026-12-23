# Tender Assistant (Claude + Supabase) — Setup Guide

Is guide ko follow karke aap poora system apne account me setup kar sakte ho. Koi coding nahi chahiye, sirf copy-paste.

## 1. Ye system kya hai

```
Aap (Claude chat me Hindi / Hinglish / English me baat karo)
        |
     Claude  ---- padhta hai tender PDF, samajhta hai, faisla leta hai
        |
   MCP connector (ek secret link)
        |
Supabase Edge Function "tender-mcp"  ---- rules check karta hai, quotes verify karta hai
        |
Supabase Database + Storage  ---- tender, eligibility, documents, files, sab kuch yahan save
```

- **Alag frontend / website nahi hai.** Claude chat hi aapka screen hai.
- **Koi alag AI model ya API key nahi chahiye.** Sirf Claude subscription.
- Aap bas tender PDF doge aur normal bhasha me bologe. Claude khud tender save karta hai, eligibility check karta hai, checklist banata hai, aur batata hai aage kya karna hai.
- Jo Claude ko nahi pata, wo aapse poochta hai. Bina proof ke kabhi "Pass" nahi likhta.

## 2. Pehle ye cheezein chahiye

| Cheez | Kyun |
|---|---|
| Supabase account (free chalega) | database aur files ke liye |
| Claude account: Claude Code ya claude.ai (Pro/Team) | aapka "frontend" |
| claude.ai use karna ho to org **owner** access | owner hi custom connector add kar sakta hai |
| Computer par Node.js | Supabase CLI chalane ke liye (sirf setup me) |
| Ye `claude-mcp` folder | isme database aur server ka poora code hai |

## 3. Setup — step by step (kul ~30 minute)

### Step 1 — Naya Supabase project banao
1. https://supabase.com/dashboard par jao, **New project** dabao.
2. Naam: `tender-claude` (kuch bhi chalega). Database password likh ke rakh lo. Region: Mumbai (South Asia) best hai.
3. Project ban jaye to **Project Settings → General** me **Reference ID** copy karke rakh lo (jaise `abcdefghijklmnop`). Isse neeche `<REF>` likha hai.

### Step 2 — Database tables banao (7 SQL files, is order me)
1. Supabase dashboard me **SQL Editor → New query** kholo.
2. Folder `claude-mcp/supabase/migrations/` se files **ek-ek karke, is hi order me** kholo, poora text copy karo, SQL Editor me paste karo, **Run** dabao. Har file ke baad "Success" aana chahiye:

| Order | File | Kaam |
|---|---|---|
| 1 | `001_core_schema.sql` | saari tables, views, security |
| 2 | `002_fixes.sql` | chhote fixes |
| 3 | `003_playbook_seed.sql` | Claude ke kaam karne ke rules (har stage ke liye) |
| 4 | `004_requirement_history.sql` | original vs corrigendum-amended view |
| 5 | `005_eligibility_criterion_flag.sql` | eligibility summary fix |
| 6 | `006_file_storage.sql` | file storage (certificates, letterhead) |
| 7 | `007_playbook_response_format.sql` | Claude ke jawab ka format aur "sab kuch record karo" rule |

Check: **Table Editor** me `tenders`, `company_profile`, `playbook`, `eligibility_results` jaisi tables dikhni chahiye. **Storage** me `tender-files` bucket dikhna chahiye (private).

### Step 3 — Secret banao (sabse zaroori security step)
Ye secret hi aapke system ka "taala" hai. Jiske paas link hai wo data dekh/badal sakta hai.

1. Ek **lamba random secret** banao: kam se kam 32 characters, sirf letters aur numbers. Example (isi ko copy mat karo, apna banao):
   - PowerShell: `-join ((48..57)+(65..90)+(97..122) | Get-Random -Count 40 | % {[char]$_})`
   - Ya password manager se 40 character alphanumeric.
2. Is secret ko kisi ko mat batao, chat me paste mat karo, git me mat daalo.
3. Agar 24 characters se chhota hoga to server chalega hi nahi (jaan-boojh ke).

### Step 4 — Server (Edge Function) deploy karo
Terminal kholo aur ye chalao (`claude-mcp` folder ke andar):

```bash
npm i -g supabase                       # ek baar
supabase login                          # browser khulega, allow karo
cd claude-mcp
supabase link --project-ref <REF>       # <REF> = Step 1 ka Reference ID
supabase secrets set MCP_SECRET=<aapka_secret_step3_wala>
supabase functions deploy tender-mcp --no-verify-jwt
```

`--no-verify-jwt` isliye ki security secret link se hoti hai (neeche dekho).

Check karo (browser me kholo):
`https://<REF>.supabase.co/functions/v1/tender-mcp/health`
Jawab `{"ok":true}` aana chahiye.

**Aapka MCP link** (isse Claude ko dena hai, private rakho):
```
https://<REF>.supabase.co/functions/v1/tender-mcp/<SECRET>/mcp
```

### Step 5 — Claude ko connect karo
Dono me se jo aapko chahiye:

**A) Claude Code (computer par terminal / VS Code)**
```bash
claude mcp add --transport http --scope user tender-fms "https://<REF>.supabase.co/functions/v1/tender-mcp/<SECRET>/mcp"
claude mcp list
```
`tender-fms ... Connected` dikhna chahiye. Phir **naya** Claude Code session kholo.

**B) claude.ai (browser / app)**
1. Organization **owner** se bolo: Settings → Connectors → **Add custom connector**.
2. Name: `Tender FMS`. URL: upar wala MCP link. (Koi login/OAuth fill mat karo.)
3. Ek **Project** banao (jaise `Tenders`), uske **Connectors** me `Tender FMS` ON karo.
4. Project ke **Instructions** me ye 3 line daalo:
   > Tum hamari company ke tender assistant ho. Tender-fms tools se kaam karo. User jis bhasha me bole usi me jawab do, aur shak ho to pehle ek chhota sawaal pooch lo.

   (Baaki saare rules server khud Claude ko bhej deta hai.)

### Step 6 — Pehli baar company ki details daalo
Chat me ye likho (apni details ke saath) — Claude khud save kar dega:

> Hamari company ki details save karo: RBP Energy (India) Pvt Ltd, PAN ______, GST ______, address ______, authorised signatory ______ (designation ______).

Phir apne proof documents (ek-ek karke):

> Ye CA turnover certificate hai, FY 2022-23 ka turnover Rs 1,31,89,87,534, CA Kothari Jain & Co, UDIN ______. Ise company documents me save karo.

Fir Claude ek **upload link** dega. Us link ko browser me kholo, asli PDF chuno, Upload dabao. File Supabase Storage me save ho jayegi.

Ye bhi daal do (ek baar): net worth certificate, audited balance sheet, ITR, GST certificate, experience/completion certificates, test reports, ISO, MSME, power of attorney, bank details, **letterhead, logo, signature, stamp**.

> Letterhead save karo.  *(Claude link dega, aap letterhead ki file upload karo.)*

### Step 7 — Pehla tender chalao
Claude me tender PDF (aur corrigendum ho to wo bhi) attach karo aur bolo:

> Ye naya tender aaya hai, ye lo PDF aur corrigendum. Process karo.

Claude ye karega: tender details save, packages/categories, corrigendum ke changes (original vs naya), eligibility requirements, document checklist, sample display ki date, EMD/tender fee — aur end me 2-5 line me batayega kya hua, kya baaki hai, aapse kya chahiye.

## 4. Roz ke kaam — example messages (aise hi bolo)

| Aap bolo | Claude kya karega |
|---|---|
| "Kya pending hai?" / "Dashboard dikhao" | saare tenders, stage, deadline, missing documents |
| "Kaun si tender ki last date nazdeek hai?" | deadlines, sabse pehle wali upar |
| "Hum is tender ke liye eligible hain?" | turnover, experience, net worth check; proof na ho to "Under Review" |
| "Corrigendum me kya badla?" | original vs amended wording, page number ke saath |
| "Is tender ki poori report do" | dates, eligibility, checklist, sample, EMD, aur **action items (kya karna baaki)** |
| "Net worth certificate mil gaya, ye lo" | document register + upload link + checklist me Ready |
| "Checklist ka #5 Not Applicable kar do, kyunki consortium nahi hai" | status badal ke note ke saath save |
| "EMD ka UTR 123456789012 hai, 20 Dec ko pay kiya" | EMD payment record |
| "Sample ke liye MAF aur Consent Letter banao" | letter draft (company details + letterhead ke saath) |
| "Letterhead ka link do" / "Turnover certificate ka link do" | 1 ghante ka download link |
| "Technical opening me hum L2 aaye" | bid results save |
| "Work order mila, number ___, value ___" | work order aur bank guarantee save |

**Claude jab sawaal pooche** (jaise "Cat-I aur Cat-II dono me bid karna hai?"), seedha jawab do. Isse galat guess nahi hota.

## 5. Jo kaam Claude NAHI karega (aapko karna hai)
- Portal par bid upload / final submit
- Paise bhejna (EMD / fee payment) — UTR milne par Claude ko bata do
- Letter par sign / stamp lagana
- Bina proof ke "Pass" — ye system rok deta hai

## 6. Security checklist (zaroori)
- [ ] `MCP_SECRET` 32+ random characters ka hai
- [ ] Secret kisi chat, email, git ya screenshot me nahi gaya (gaya ho to naya banao, Step 3-5 dobara)
- [ ] Database ki tables par **RLS ON** hai aur koi public policy nahi (migration 001 ye khud karta hai). Isliye data sirf server (service role) se hi padha/likha ja sakta hai
- [ ] Storage bucket `tender-files` **private** hai (Storage me dekho)
- [ ] Supabase me `SUPABASE_SERVICE_ROLE_KEY` kabhi kisi ko mat do
- [ ] Secret badalna ho: `supabase secrets set MCP_SECRET=<naya>` → Claude connector ka URL update karo
- [ ] Jo log ye link/connector use karte hain wo sab company ka data dekh sakte hain. Sirf bharose ke logon ko do

## 7. Problem aaye to

| Dikkat | Kya karo |
|---|---|
| Health link 404 | secret 24 se chhota hai, ya `supabase secrets set` nahi hua. Dobara set karke deploy karo |
| `claude mcp list` me connect nahi | URL me secret galat/space hai. `claude mcp remove tender-fms` phir dobara add |
| Claude ke paas tools nahi dikhte | **naya** chat/session kholo (purane me naye tools load nahi hote) |
| claude.ai me "Add custom connector" disabled | org owner ko karna padega ya apne personal account me try karo |
| Quote "NOT VERIFIED" aaya | us page ka text save nahi hua. Claude se bolo "wo page dobara padh ke save karo" |
| Upload link "already used / expired" | Claude se naya link maango |
| "Pass" nahi ban raha | sahi hai: proof (certificate) save karna padega, tab Pass lagega |
| Tender ID galat/duplicate | Claude se bolo "tender ka ID bid number jaisa hi rakho" |

## 8. Abhi ki limitations (sach-sach)
- Claude ko chat me di hui file server nahi dekh sakta, isliye asli file ke liye **upload link** use hota hai (Step 6).
- Bahut bade tender (100+ pages) me Claude sirf zaroori pages ka text save karta hai. Report me "only X of Y pages stored" dikhta hai. Aap bolo to wo aur pages bhi save kar dega.
- Koi alag website/dashboard nahi hai. Sab Claude chat me dikhta hai.
- Kaam aapke bolne par hi shuru hota hai. Apne aap background me nahi chalta.
- Sab changes "claude" naam se log hote hain. Alag-alag user ka alag naam abhi nahi.
- Tender documents me alag-alag formats hote hain. Pehle 2-3 tenders par output dhyan se check kar lo, phir bharosa badhao.

## 9. Backup aur data
- Supabase dashboard → **Database → Backups** me backup dekho. Production me Pro plan par daily backup milta hai.
- Data export: Table Editor se CSV, ya Claude se "is tender ki report do" aur save kar lo.
- Har change `activity_log` table me record hota hai (kisne, kab, kya).

## 10. Folder me kya hai
```
claude-mcp/
  CLIENT_SETUP.md                  <- ye guide
  supabase/
    migrations/001..006_*.sql      <- database (Step 2)
    functions/tender-mcp/
      index.ts                     <- server ka code (Step 4)
      deno.json                    <- libraries ki list
```
