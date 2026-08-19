"""travel-kit 宠物 sprite 生成器 — xAI 图片 API
用法:
  python scripts/travel-pets-gen.py list                     # 列出可用图像模型
  python scripts/travel-pets-gen.py gen <name> "<prompt>"    # 生成一张图到 assets/pets/raw/<name>.png
"""
import json, urllib.request, base64, os, sys

API_KEY_FILE = os.path.expanduser('~/Desktop/x.txt')
OUT_DIR = 'D:/BlackGoatEgg/travel-kit/assets/pets/raw'
PROXY = 'http://127.0.0.1:7897'

def load_key():
    with open(API_KEY_FILE) as f:
        for line in f.read().splitlines():
            line = line.strip()
            if line.startswith('xai-'):
                return line
    raise RuntimeError('xai key not found in ' + API_KEY_FILE)

proxy_support = urllib.request.ProxyHandler({'https': PROXY})
urllib.request.install_opener(urllib.request.build_opener(proxy_support))

KEY = load_key()
HEADERS = {'Authorization': f'Bearer {KEY}', 'Content-Type': 'application/json'}

def list_models():
    req = urllib.request.Request('https://api.x.ai/v1/models', headers=HEADERS)
    data = json.load(urllib.request.urlopen(req, timeout=30))
    for m in data.get('data', []):
        if 'image' in m.get('id', '').lower():
            print(m['id'])

def gen(name, prompt, model='grok-2-image'):
    os.makedirs(OUT_DIR, exist_ok=True)
    body = json.dumps({
        'model': model,
        'prompt': prompt,
        'n': 1,
        'response_format': 'b64_json',
    }).encode()
    req = urllib.request.Request('https://api.x.ai/v1/images/generations',
                                 data=body, headers=HEADERS)
    try:
        result = json.load(urllib.request.urlopen(req, timeout=180))
    except urllib.error.HTTPError as e:
        print(f'HTTP {e.code}: {e.read().decode()[:800]}')
        sys.exit(1)
    for item in result.get('data', []):
        if 'b64_json' in item:
            out = os.path.join(OUT_DIR, name + '.png')
            with open(out, 'wb') as f:
                f.write(base64.b64decode(item['b64_json']))
            print('saved:', out)
            return
        elif 'url' in item:
            out = os.path.join(OUT_DIR, name + '.png')
            urllib.request.urlretrieve(item['url'], out)
            print('saved (url):', out)
            return
    print('no image in response:', json.dumps(result)[:500])

if __name__ == '__main__':
    cmd = sys.argv[1] if len(sys.argv) > 1 else 'list'
    if cmd == 'list':
        list_models()
    elif cmd == 'gen':
        gen(sys.argv[2], sys.argv[3], sys.argv[4] if len(sys.argv) > 4 else 'grok-2-image')
