"""Build or query the private multilingual duplicate index on a trusted machine."""
import argparse
import http.client
import json
import os
import socket
from pathlib import Path
import subprocess
import sys


ROOT = Path(__file__).resolve().parent
MODEL = "Qwen/Qwen3-Embedding-4B-Q4_K_M"
QUERY_PREFIX = "Instruct: Given an issue search query, retrieve issue reports that describe the corresponding problem.\nQuery: "
# llama-server reserves one position in a 512-token context.
MAX_INPUT_TOKENS = 511


class ModelConnection(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__("localhost", timeout=120)
        self.path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)


def model_request(path, route, payload):
    connection = ModelConnection(path)
    try:
        connection.request("POST", route, json.dumps(payload), {"Content-Type": "application/json"})
        response = connection.getresponse()
        if response.status != 200:
            raise RuntimeError(f"Embedding service returned HTTP {response.status}")
        return json.load(response)
    finally:
        connection.close()


def encode(path, texts, query=False):
    vectors = []
    for text in texts:
        value = QUERY_PREFIX + text if query else text
        # Byte-level tokenization plus the final special token fits short inputs.
        if len(value.encode("utf-8")) >= MAX_INPUT_TOKENS:
            tokens = model_request(path, "/tokenize", {"content": value, "add_special": True})["tokens"]
            if len(tokens) > MAX_INPUT_TOKENS:
                value = tokens[:MAX_INPUT_TOKENS - 1] + tokens[-1:]
        result = model_request(path, "/v1/embeddings", {
            "model": MODEL, "input": value, "encoding_format": "float",
        })
        vector = result["data"][0]["embedding"]
        if result["model"] != MODEL or len(vector) != 2560:
            raise ValueError("Unexpected model or embedding dimension")
        vectors.append(vector)
    return vectors


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--offline", action="store_true", help="Use the local database directly for administration")
    parser.add_argument("--socket", default=os.environ.get("FIXERBOARD_EMBEDDING_SOCKET"),
                        required="FIXERBOARD_EMBEDDING_SOCKET" not in os.environ)
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("worker", help="Encode text batches over standard input and output")
    commands.add_parser("index")
    search = commands.add_parser("search")
    search.add_argument("project")
    search.add_argument("query")
    args = parser.parse_args()
    if args.action == "worker":
        for line in sys.stdin:
            job = json.loads(line)
            vectors = encode(args.socket, job["texts"], query=job["query"])
            print(json.dumps(vectors, allow_nan=False), flush=True)
        return

    local = subprocess.Popen(["node", ROOT / "local-search.ts"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) if args.offline else None
    def request(op, data=None):
        if local:
            local.stdin.write(json.dumps([op, data]) + "\n")
            local.stdin.flush()
            return json.loads(local.stdout.readline())
        method, endpoint = {"next": ("GET", "embeddings"), "save": ("POST", "embeddings"), "search": ("POST", "similar")}[op]
        result = subprocess.run(["node", ROOT / "request.ts", method, "/api/"+endpoint],
                                input=json.dumps(data), capture_output=True, text=True)
        if result.returncode:
            raise RuntimeError(result.stderr or result.stdout)
        return json.loads(result.stdout)
    try:
        total = 0
        while True:
            batch = request("next")
            if batch["model"] != MODEL:
                raise ValueError("Server model differs from local model")
            docs = batch["documents"]
            if not docs:
                break
            for start in range(0, len(docs), 8):
                group = docs[start:start+8]
                embeddings = encode(args.socket, [doc["body"] for doc in group])
                items = [dict(key=d["key"], digest=d["digest"], embedding=v) for d,v in zip(group,embeddings)]
                total += request("save", {"model": MODEL, "items": items})["updated"]
            print(f"Indexed {total} fragments", file=sys.stderr, flush=True)
        if args.action == "search":
            hits = request("search", {"project": args.project, "query": args.query, "model": MODEL, "embedding": encode(args.socket, [args.query], query=True)[0]})
            print(json.dumps(hits, indent=2, ensure_ascii=False))
    finally:
        if local:
            local.stdin.close()
            if local.wait():
                raise RuntimeError("Local index process failed")
if __name__ == "__main__":
    main()
