FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt && install -d -m 0700 -o 10001 -g 10001 /data
COPY reader.py bootstrap.py ./
USER 10001:10001
EXPOSE 8080
CMD ["python", "reader.py"]
