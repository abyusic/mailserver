# ============================================
# DOCKERFILE
# ============================================
# Ye tumhare mail server ko ek container mein pack karta hai.
# Container = ek chhota virtual machine jaisa, isolated aur portable.
#
# Build: docker build -t mailserver .
# Run:   docker run -p 3000:3000 mailserver
# ============================================

# --- Stage 1: Build ---
# Pehle TypeScript ko JavaScript mein compile karo
FROM node:20-alpine AS builder

WORKDIR /app

# Package files pehle copy karo (caching ke liye)
COPY package*.json ./
RUN npm ci

# Ab source code copy karo aur build karo
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# --- Stage 2: Production ---
# Sirf compiled code + production dependencies rakho (image chhoti hogi)
FROM node:20-alpine AS production

WORKDIR /app

# Sirf production dependencies install karo
COPY package*.json ./
RUN npm ci --omit=dev

# Built code copy karo builder stage se
COPY --from=builder /app/dist ./dist

# Public folder (dashboard UI)
COPY public ./public

# Non-root user (security ke liye)
RUN addgroup -S appgroup && adduser -S appuser -G appgroup
USER appuser

# Port expose karo
EXPOSE 3000

# Start!
CMD ["node", "dist/index.js"]
