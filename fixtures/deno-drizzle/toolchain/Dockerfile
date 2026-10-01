# Node toolchain for the migrator service only: drizzle-kit generate. Public base image, pinned by
# version and digest; drizzle-kit/drizzle-orm are locked by package-lock.json and installed with
# `npm ci` into /node_modules so Node resolves them for the /app worktree mount.
FROM node:22.20.0-alpine@sha256:dbcedd8aeab47fbc0f4dd4bffa55b7c3c729a707875968d467aaaea42d6225af
WORKDIR /
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
ENV PATH=/node_modules/.bin:$PATH
WORKDIR /app
