FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json* ./
# Install all deps (incl. dev) so the TypeScript build can run, then build.
RUN npm install
COPY tsconfig.json ./
COPY src ./src
RUN npm run build
# Drop devDependencies (tsx, typescript, pglite, ...) from the runtime image.
# The compiled dist/ is already built, so only production deps remain.
RUN npm prune --omit=dev
RUN chown -R node:node /app
USER node
ARG RENDER_GIT_COMMIT=unknown
ENV BUILD_COMMIT=${RENDER_GIT_COMMIT}
ENV NODE_ENV=production
CMD ["node", "dist/scripts/http-server.js"]
