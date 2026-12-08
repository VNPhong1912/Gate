FROM python:3.12-alpine

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PORT=3000

WORKDIR /app

COPY server.py ./
COPY public ./public

EXPOSE 3000

CMD ["python", "-u", "server.py"]
