# 📧 Multi-Provider Mail Server

mail connector use krna hai .local host as a server serve krega

Apna mail server — Brevo, Resend, Mailjet, SMTP2GO, Mailtrap sab ek saath. Smart routing se 950+ emails/day FREE mein bhejo.

## Kya hai ye?

Ye ek email API server hai jo multiple free SMTP providers use karta hai. Ek ka quota khatam → automatically next pe switch. Resend/Mailgun jaisa apna system, poora free.

**Free limits combined:**
| Provider | Daily | Monthly |
|----------|-------|---------|
| Brevo | 300 | 9,000 |
| Resend | 100 | 3,000 |
| Mailjet | 200 | 6,000 |
| SMTP2GO | 200 | 1,000 |
| Mailtrap | 150 | 4,000 |
| **Total** | **950** | **23,000** |

## Quick Start (5 minutes)

### Step 1: Clone + Install

```bash
git clone <your-repo-url>
cd mailserver
npm install
```

### Step 2: Environment Setup

```bash
cp .env.example .env
```

Ab `.env` file open karo aur apne credentials dalo (neeche guide hai).

### Step 3: Redis Start Karo

Option A — Docker se (easy):
```bash
docker run -d --name redis -p 6379:6379 redis:7-alpine
```

Option B — Docker Compose se (recommended, sab ek saath):
```bash
docker compose up -d
```

### Step 4: Server Start

```bash
# Development (auto-reload on code change):
npm run dev

# Production:
npm run build && npm start
```

### Step 5: Test Karo

```bash
curl -X POST http://localhost:3000/api/send \
  -H "Content-Type: application/json" \
  -H "x-api-key: your-secret-api-key-here" \
  -d '{
    "from": "You <hello@yourdomain.com>",
    "to": "someone@gmail.com",
    "subject": "Hello from my mail server!",
    "html": "<h1>It works!</h1><p>Mera apna mail server chal raha hai!</p>"
  }'
```

## Provider Signup Guide (Free)

### 1. Brevo (300/day)
1. Go to: https://app.brevo.com/account/register
2. Verify email
3. Go to: SMTP & API → SMTP Settings
4. Copy SMTP key
5. `.env` mein dalo:
   ```
   BREVO_USER=your-login-email@example.com
   BREVO_PASS=xsmtpsib-xxxxxxxx
   ```

### 2. Resend (100/day)
1. Go to: https://resend.com/signup
2. Dashboard → API Keys → Create
3. `.env` mein dalo:
   ```
   RESEND_API_KEY=re_xxxxxxxxxx
   ```

### 3. Mailjet (200/day)
1. Go to: https://app.mailjet.com/signup
2. Account Settings → SMTP and SEND API Settings
3. `.env` mein dalo:
   ```
   MAILJET_API_KEY=your-api-key
   MAILJET_SECRET_KEY=your-secret-key
   ```

### 4. SMTP2GO (200/day)
1. Go to: https://www.smtp2go.com/signup
2. Settings → SMTP Users → Add User
3. `.env` mein dalo:
   ```
   SMTP2GO_USER=your-smtp-username
   SMTP2GO_PASS=your-smtp-password
   ```

### 5. Mailtrap (150/day)
1. Go to: https://mailtrap.io/signup
2. Sending Domains → domain add karo aur DNS records verify karo
3. Domain kholo → Integration → SMTP tab → API token copy karo
4. `.env` mein dalo:
   ```
   MAILTRAP_API_TOKEN=your-mailtrap-api-token
   ```

   Username hamesha `api` hota hai, isliye alag se set karne ki zarurat nahi.

   ⚠️ **Live sending stream chahiye** (`live.smtp.mailtrap.io`), sandbox wala nahi. Sandbox emails actually deliver nahi hote — sirf Mailtrap ke test inbox mein capture hote hain.

**IMPORTANT:** Har provider pe apna domain verify karna mat bhoolna! Bina verify ke emails spam mein jayengi ya reject hongi.

## API Endpoints

### POST /api/send — Email Bhejo
```bash
curl -X POST http://localhost:3000/api/send \
  -H "Content-Type: application/json" \
  -H "x-api-key: YOUR_API_KEY" \
  -d '{
    "from": "Name <you@yourdomain.com>",
    "to": "recipient@gmail.com",
    "subject": "Test Email",
    "html": "<h1>Hello!</h1>",
    "text": "Hello! (plain text fallback)"
  }'
```

### GET /api/status — Quota Check
```bash
curl http://localhost:3000/api/status \
  -H "x-api-key: YOUR_API_KEY"
```

Response:
```json
{
  "strategy": "priority",
  "providers": [
    { "provider": "brevo", "dailyUsed": 45, "dailyLimit": 300, "isAvailable": true },
    { "provider": "resend", "dailyUsed": 0, "dailyLimit": 100, "isAvailable": true }
  ],
  "totalDailyRemaining": 755
}
```

### POST /api/config/strategy — Strategy Switch
```bash
# Round-robin pe switch karo
curl -X POST http://localhost:3000/api/config/strategy \
  -H "Content-Type: application/json" \
  -H "x-api-key: YOUR_API_KEY" \
  -d '{ "strategy": "round-robin" }'
```

Options: `priority`, `round-robin`, `failover`

### POST /api/config/provider — Provider Settings
```bash
# Resend disable karo
curl -X POST http://localhost:3000/api/config/provider \
  -H "Content-Type: application/json" \
  -H "x-api-key: YOUR_API_KEY" \
  -d '{ "provider": "resend", "enabled": false }'

# Mailjet ko top priority banao
curl -X POST http://localhost:3000/api/config/provider \
  -H "Content-Type: application/json" \
  -H "x-api-key: YOUR_API_KEY" \
  -d '{ "provider": "mailjet", "priority": 1 }'
```

### GET /api/health — Health Check
```bash
curl http://localhost:3000/api/health
```

## Docker Deployment (Oracle VM pe)

```bash
# 1. VM pe Docker install karo
sudo apt update && sudo apt install docker.io docker-compose-plugin -y

# 2. Code clone karo
git clone <your-repo-url>
cd mailserver

# 3. .env banao
cp .env.example .env
nano .env    # credentials dalo

# 4. Launch!
docker compose up -d

# 5. Logs dekho
docker compose logs -f
```

## Routing Strategies Explained

| Strategy | Kaise kaam karta hai | Kab use karo |
|----------|---------------------|--------------|
| **priority** | Pehle #1 provider se bhejta hai, quota full → next | Default, safe choice |
| **round-robin** | Har email alag provider se (1→2→3→4→1...) | Load balance karna ho |
| **failover** | Sirf primary use, fail hone pe next | Ek provider pe trust zyada ho |

## Project Structure

```
mailserver/
├── src/
│   ├── api/            ← API routes + auth middleware
│   ├── config/         ← Types + env loading
│   ├── providers/      ← Brevo, Resend, Mailjet, SMTP2GO, Mailtrap modules
│   ├── quota/          ← Redis quota tracking
│   ├── router/         ← Smart routing logic
│   └── index.ts        ← Entry point
├── .env.example        ← Credential template
├── docker-compose.yml  ← One-click deployment
├── Dockerfile          ← Container build
└── package.json
```

## Naya Provider Add Karna Ho Toh?

1. `src/providers/` mein `newprovider.provider.ts` banao (copy any existing one)
2. `src/providers/index.ts` mein factory mein add karo
3. `src/config/index.ts` mein config add karo
4. `.env` mein credentials dalo
5. Done! Router automatically pick kar lega.

## Troubleshooting

**"All providers exhausted"** → Sab ka quota khatam ho gaya aaj ka. Kal reset hoga, ya naya provider add karo.

**"Unauthorized"** → x-api-key header check karo. .env mein API_KEY se match hona chahiye.

**"Redis connection error"** → Redis chal raha hai? `docker compose up redis -d` try karo.

**Emails spam mein ja rahi hain** → Domain verify karo provider pe (SPF, DKIM records add karo DNS mein).

Oracle to be added
