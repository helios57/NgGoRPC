# Demo app served by nginx. Build context: the repository root.
#
# COVERAGE (build arg, empty by default): when non-empty, the demo app is built
# with the `coverage` configuration on top of `production`, which adds script
# source maps so the E2E suite can map V8 coverage back to the client library
# sources. The regular image ships no source maps.
FROM node:26-alpine AS builder

ARG COVERAGE=

WORKDIR /app

COPY frontend/package*.json ./
RUN npm ci

COPY frontend/ ./

RUN npm run build:lib
RUN npm run build:demo -- --configuration "production${COVERAGE:+,coverage}"

FROM nginx:alpine

COPY --from=builder /app/dist/demo-app/browser/ /usr/share/nginx/html/
COPY demo-app/nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]
