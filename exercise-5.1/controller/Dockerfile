FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /usr/src/app

COPY package.json controller.js ./

USER node

EXPOSE 8080

CMD ["node", "controller.js"]
