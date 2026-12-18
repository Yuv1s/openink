# Local copy of the PDF checkers CI uses (Ubuntu's pdfsig and qpdf).
FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends poppler-utils qpdf ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /w
