FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl xz-utils libx11-6 libxi6 libxkbcommon0 libgl1 libegl1 libsm6 libxext6 libxrender1 libxfixes3 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
COPY src ./src
# Blender downloaded at build (389MB tarball from official mirror)
RUN mkdir -p blender && curl -L -o blender/b.tar.xz https://ftp.halifax.rwth-aachen.de/blender/release/Blender5.3/blender-5.3.0-linux-x64.tar.xz && tar -xf blender/b.tar.xz -C blender && rm blender/b.tar.xz
ENV PORT=7860 BLENDER_BIN=/app/blender/blender-5.3.0-linux-x64/blender OUTPUT_DIR=/tmp/blender-mcp-output
EXPOSE 7860
CMD ["node","src/server.js"]
