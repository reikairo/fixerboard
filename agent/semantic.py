"""Build or query the private multilingual duplicate index on a trusted machine."""
import argparse
import http.client
import json
import math
import os
import socket
from pathlib import Path
import subprocess
import sys


ROOT = Path(__file__).resolve().parent
MODEL = "Qwen/Qwen3-Embedding-4B-Q4_K_M"
QUERY_PREFIX = "Instruct: Retrieve matching issues.\nQuery: "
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


def windows(path, text, query=False):
    # The last token is the Qwen pooling token. Keep the original first
    # window so existing embeddings can be retained during the upgrade.
    value = QUERY_PREFIX + text if query else text
    if len(value.encode("utf-8")) < MAX_INPUT_TOKENS:
        return [value]
    tokens = model_request(path, "/tokenize", {"content": value, "add_special": True})["tokens"]
    if len(tokens) <= MAX_INPUT_TOKENS:
        return [value]
    header = []
    content = tokens[:-1]
    if query:
        # Each window is an independent retrieval request. Repeat the
        # instruction without counting it as part of the text overlap.
        header = model_request(path, "/tokenize", {"content": QUERY_PREFIX, "add_special": False})["tokens"]
        content = model_request(path, "/tokenize", {"content": text, "add_special": False})["tokens"]
    width = MAX_INPUT_TOKENS - 1 - len(header)
    overlap = 64
    parts = []
    for start in range(0, len(content), width - overlap):
        parts.append(header + content[start:start + width] + tokens[-1:])
        if start + width >= len(content):
            break
    return parts


def embed(path, value):
    result = model_request(path, "/v1/embeddings", {
        "model": MODEL, "input": value, "encoding_format": "float",
    })
    vector = result["data"][0]["embedding"]
    if result["model"] != MODEL or len(vector) != 2560:
        raise ValueError("Unexpected model or embedding dimension")
    return vector


def encode(path, texts, query=False):
    vectors = []
    for text in texts:
        parts = windows(path, text, query=query)
        encoded = [embed(path, value) for value in parts]
        if query and len(encoded) > 1:
            # The query cache and the SQL ranking both use one unit vector.
            combined = [math.fsum(column) for column in zip(*encoded)]
            norm = math.sqrt(math.fsum(x * x for x in combined))
            if not norm:
                raise ValueError("Empty query embedding")
            vectors.append([x / norm for x in combined])
        else:
            vectors.extend(encoded)
    return vectors


def index_item(path, doc):
    parts = windows(path, doc["body"])
    vectors = [None if i == 0 and doc.get("reuse") else embed(path, value)
               for i, value in enumerate(parts)]
    return dict(key=doc["key"], digest=doc["digest"], windows=vectors)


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
        document = None
        for line in sys.stdin:
            job = json.loads(line)
            if job["query"]:
                result = encode(args.socket, [job["text"]], query=True)
            else:
                # One window per turn lets interactive queries run between them.
                i = job["part"]
                # Retain only the unfinished document across interactive queries.
                if not i or document != job["text"]:
                    document = job["text"]
                    parts = windows(args.socket, document)
                result = [None if job["reuse"] and i == 0 else embed(args.socket, parts[i]),
                          i + 1 < len(parts)]
                if not result[1]:
                    document = parts = None
            print(json.dumps(result, allow_nan=False), flush=True)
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
                items = [index_item(args.socket, doc) for doc in group]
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
