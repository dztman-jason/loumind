# 朗读用的运行库需要 glibc，所以不用 alpine
FROM node:26-slim
ENV NODE_ENV=production DATA_DIR=/data PORT=8790 LD_LIBRARY_PATH=/app/node_modules/sherpa-onnx-linux-x64:/app/node_modules/sherpa-onnx-linux-arm64
WORKDIR /app
COPY package.json package-lock.json ./
# 只装 PDF、OCR 和朗读的运行库，不执行任何安装脚本；删掉用不到的浏览器版本以减小镜像
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit \
 && cd node_modules/onnxruntime-web/dist && find . -type f ! -name 'ort.node.min.mjs' ! -name 'ort-wasm-simd-threaded.mjs' ! -name 'ort-wasm-simd-threaded.wasm' -delete \
 && npm cache clean --force
COPY LICENSE THIRD-PARTY.md ./
COPY models ./models
COPY src ./src
COPY public ./public
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8790
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD node -e "fetch('http://127.0.0.1:8790/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/server.mjs"]
