FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
ENV NODE_ENV=production UPLOAD_DIR=/data/uploads
USER node
EXPOSE 3000
CMD ["node", "server.js"]
