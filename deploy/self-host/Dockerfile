# The open-source room host, serving a build directly over WebSocket with room state on disk.
# Build from the repository root:
#
#   docker build -f deploy/self-host/Dockerfile -t irt-room-host .
#
# Run with a build from irt build mounted at /build and room state in the irt-data volume:
#
#   docker run -p 7350:7350 -v irt-data:/data -v "$PWD/.irt/build/stage:/build:ro" \
#     -e IRT_SIGNING_KEYS -e IRT_GUEST_KEY irt-room-host
#
# See docs/tools/self-hosting.public.md for the configuration.

# The native room core as wasm, which @irtio/room ships for native room types. rustup installs
# the toolchain rust-toolchain.toml names, with its wasm target.
FROM rust:1-slim-bookworm AS wasm
WORKDIR /src
COPY . .
RUN scripts/native-wasm.sh

FROM node:24-bookworm-slim AS build
WORKDIR /src
COPY . .
COPY --from=wasm /src/packages/room/wasm packages/room/wasm
# Only the root tools and the protocol and room host packages, from the lockfile. The room host's
# TypeScript alone, as its wasm module is built above.
RUN npm ci --ignore-scripts --no-audit --no-fund --include-workspace-root -w packages/protocol -w packages/room \
 && npm run build -w packages/protocol \
 && npm exec -w packages/room -- tsc -p tsconfig.build.json \
 && mkdir /pack \
 && npm pack --pack-destination /pack -w packages/protocol -w packages/room

FROM node:24-bookworm-slim
COPY --from=build /pack /pack
# Both tarballs in one install, so @irtio/room's dependency on @irtio/protocol is the local one and
# never a package of that name from the registry.
RUN mkdir /opt/irt \
 && cd /opt/irt \
 && npm init -y >/dev/null \
 && npm install --omit=dev --no-audit --no-fund /pack/irtio-protocol-*.tgz /pack/irtio-room-*.tgz \
 && rm -rf /pack /root/.npm \
 && mkdir /data /build \
 && chown node:node /data
ENV PATH=/opt/irt/node_modules/.bin:$PATH \
    NODE_ENV=production \
    IRT_HOSTNAME=0.0.0.0 \
    IRT_PORT=7350 \
    IRT_DATA=/data
USER node
VOLUME /data
EXPOSE 7350
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:' + process.env.IRT_PORT + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
ENTRYPOINT ["irt-room-host"]
CMD ["/build"]
