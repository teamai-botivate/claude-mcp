# Tender Assistant — Claude + Supabase

Claude ko apna tender assistant banao: tender PDF do, Hindi / Hinglish / English me baat karo, baaki Claude sambhalta hai (eligibility, documents checklist, corrigendum changes, EMD, sample, letters, deadlines). Data aapke apne Supabase me rehta hai.

Poori setup guide: [CLIENT_SETUP.md](CLIENT_SETUP.md)

## Sabse aasaan tarika: Claude se hi setup karwao

1. Claude Code kholo (ya claude.ai me **GitHub connector** se ye repo connect karo).
2. Ye repo clone karo / connect karo.
3. Claude ko ye prompt do:

```
Is repo ki CLIENT_SETUP.md aur AGENT_SETUP.md padho. Mujhe is Tender Assistant ka poora setup
apne naye Supabase project me karwana hai. Tum khud jo kar sakte ho wo karo (SQL files chalana,
secret banana, function deploy karna, connector add karna). Jo mujhe khud karna hai (login,
account me click, owner se connector add karwana) wo ek-ek step me, simple Hinglish me batao
aur jab main "ho gaya" bolun tab aage badho. Har step ke baad check karo ki kaam hua ya nahi.
Secret ya keys kabhi chat me print mat karna.
```

Claude setup ke steps khud chalayega aur jahan aapki zarurat hogi wahan ruk ke batayega.

## Folder
```
CLIENT_SETUP.md          step-by-step guide (insaano ke liye)
AGENT_SETUP.md           checklist jo Claude follow karta hai
supabase/migrations/     database (001..006, isi order me)
supabase/functions/tender-mcp/   server (Edge Function)
```

## Zaroori
- Secret (`MCP_SECRET`) kabhi git me ya chat me mat daalo. 32+ random letters-numbers.
- Har client apna alag Supabase project aur alag secret use kare.
