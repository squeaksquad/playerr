# Playerr ingest container: ffmpeg + flac + the same Python pipeline the CLI uses.
FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg flac ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY playerr_ingest.py server.py ./
ENV PYTHONUNBUFFERED=1
EXPOSE 8080
CMD ["python", "server.py"]
