FROM node:24-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY sql ./sql
USER node
EXPOSE 4000
CMD ["node", "src/server.js"]
