# syntax=docker/dockerfile:1.7
FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM deps AS build
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim AS runtime
ARG SENTRY_RELEASE=""
ENV NODE_ENV=production SENTRY_RELEASE=$SENTRY_RELEASE
WORKDIR /app
# Code steps (SANDBOX_PROVIDER=process, for hosts without Docker such as Railway): Python with the
# same libraries as sandbox/Dockerfile, plus setpriv/unshare/prlimit (util-linux) and pkill (procps).
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-pip fonts-dejavu-core procps util-linux \
 && pip3 install --no-cache-dir --break-system-packages \
      pandas==2.2.3 numpy==2.1.3 matplotlib==3.9.2 openpyxl==3.1.5 xlsxwriter==3.2.0 \
      fpdf2==2.8.1 python-dateutil==2.9.0.post0 pypdf==5.1.0 tabulate==0.9.0 \
 && apt-get purge -y python3-pip && apt-get autoremove -y && rm -rf /var/lib/apt/lists/* /root/.cache
# Warm matplotlib's font cache once; each run gets a copy so its first chart isn't slow.
RUN MPLCONFIGDIR=/usr/local/share/mpl python3 -c "import matplotlib; matplotlib.use('Agg'); import matplotlib.pyplot" && chmod -R a+rX /usr/local/share/mpl
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
COPY package.json ./
# The server runs as root only so each code step can get its own throwaway user id (setpriv), no
# network (unshare --net) and limits (prlimit): user code never runs as root or as the server's
# user, so it can't read the server's settings or memory. See src/sandbox/index.ts.
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--import", "./dist/telemetry.js", "dist/main.js"]
