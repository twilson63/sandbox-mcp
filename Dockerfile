FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install
COPY tsconfig.json ./
COPY src ./src
RUN npm run build
RUN chown -R node:node /app
USER node
ARG RENDER_GIT_COMMIT=unknown
ENV BUILD_COMMIT=${RENDER_GIT_COMMIT}
ENV NODE_ENV=production
CMD ["node", "dist/scripts/http-server.js"]
