# Records docs/public/demo.gif with the published Portler: see record.sh.
FROM node:24-slim AS node

FROM ghcr.io/charmbracelet/vhs@sha256:fa3ee7d3a83ff04336b62cb9071ba81ad6a8ef3f55942d15b3d3cc40252b961c
RUN apt-get update && apt-get install -y --no-install-recommends git procps && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm
ARG PORTLER_VERSION
RUN npm install -g "portler@$PORTLER_VERSION"
WORKDIR /work/shop
COPY shop/ ./
RUN git init -q -b main && git add . \
  && git -c user.name=Demo -c user.email=demo@example.com commit -qm "Shop"
COPY demo.tape /demo.tape
CMD ["/demo.tape"]
