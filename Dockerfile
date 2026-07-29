# ===================================================
# Stage 1: Install all dependencies (Development + Production)
# ===================================================
FROM node:24-alpine AS dependencies
WORKDIR /app

# Copy dependency manifests
COPY package*.json ./

# Install ALL dependencies (including devDependencies for compilation)
RUN npm install

# ===================================================
# Stage 2: Build / Compile the application
# ===================================================
FROM node:24-alpine AS builder
WORKDIR /app

# Copy node_modules from the dependencies stage
COPY --from=dependencies /app/node_modules ./node_modules
COPY . .

# Compile TypeScript / bundle files (e.g., outputs to a 'dist' folder)
RUN npm run build

# Remove development dependencies to keep production light
RUN npm prune --omit=dev

# ===================================================
# Stage 3: Minimal Production Runtime
# ===================================================
FROM node:24-alpine AS runner
WORKDIR /app

# Set environment to production
ENV NODE_ENV=production

# Copy ONLY production dependencies and compiled code from previous stages
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/dist ./dist
COPY --from=builder --chown=node:node /app/package*.json ./

# Expose application port
EXPOSE 4041

# Create a non-root user for security compliance
USER node

HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
  CMD node -e "require('http').get('http://localhost:4041/health', (r) => {if (r.statusCode !== 200) throw new Error(r.statusCode)})"

# Start the application
CMD ["node", "dist/main.js"]
