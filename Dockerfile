ARG BIN_SOURCE=builder

FROM --platform=$BUILDPLATFORM rust:1-trixie AS builder
# Build the Rust binaries for all supported Linux architectures on the native
# build platform with cargo-solo. The runtime stage still runs per target
# platform, so Docker can copy the matching binary into each platform-specific
# image without compiling Rust under buildx/QEMU emulation.
ENV CARGO_SOLO_CACHE=/opt/cargo-solo
RUN apt-get update && apt-get install -y --no-install-recommends clang && \
  rm -rf /var/lib/apt/lists/* && \
  cargo install --locked cargo-solo && \
  cargo solo fetch --target x86_64-unknown-linux-musl --target aarch64-unknown-linux-musl

WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY --parents assets src ./
RUN --mount=type=cache,target=/usr/local/cargo/registry --mount=type=cache,target=/app/target \
  cargo solo build --release --locked --target x86_64-unknown-linux-musl --target aarch64-unknown-linux-musl && \
  mkdir -p /out/linux/ && \
  cp target/x86_64-unknown-linux-musl/release/ghstats /out/linux/amd64 && \
  cp target/aarch64-unknown-linux-musl/release/ghstats /out/linux/arm64

FROM scratch AS prebuilt
COPY --chmod=755 dist/amd64/ghstats /out/linux/amd64
COPY --chmod=755 dist/arm64/ghstats /out/linux/arm64

FROM ${BIN_SOURCE} AS bins

FROM alpine:latest AS runtime
LABEL org.opencontainers.image.source="https://github.com/vladkens/ghstats"
WORKDIR /app

RUN addgroup -S appgroup && adduser -S appuser -G appgroup && \
  mkdir -p /app/data && chown appuser:appgroup /app/data
USER appuser

ARG TARGETPLATFORM
COPY --from=bins /out/${TARGETPLATFORM} /app/ghstats

ENV HOST=0.0.0.0 PORT=8080
EXPOSE ${PORT}
HEALTHCHECK CMD wget --quiet --tries=1 -O - http://127.0.0.1:${PORT}/health || exit 1
CMD ["/app/ghstats"]
