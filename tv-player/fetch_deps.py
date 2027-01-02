import urllib.request, xml.etree.ElementTree as ET, pathlib, sys
ns={'m':'http://maven.apache.org/POM/4.0.0'}
OUT=pathlib.Path.home()/'workspace/tv-player/deps'; OUT.mkdir(exist_ok=True)
REPOS=['https://dl.google.com/dl/android/maven2/','https://repo.maven.apache.org/maven2/']
seen=set(); queue=[
 ('androidx.media3','media3-exoplayer','1.4.1','aar'),
 ('androidx.media3','media3-exoplayer-hls','1.4.1','aar'),
 ('androidx.media3','media3-ui','1.4.1','aar'),
]
def fetch(url):
    req=urllib.request.Request(url,headers={'User-Agent':'curl/8.0'})
    with urllib.request.urlopen(req,timeout=120) as r: return r.read()
def get(g,a,v,ext):
    path=f"{g.replace('.','/')}/{a}/{v}/{a}-{v}.{ext}"
    for repo in REPOS:
        try: return fetch(repo+path)
        except Exception: continue
    raise Exception('not found '+path)
while queue:
    g,a,v,t=queue.pop(0)
    key=(g,a)
    if key in seen: continue
    seen.add(key)
    pom=get(g,a,v,'pom')
    (OUT/f"{a}-{v}.pom").write_bytes(pom)
    # packaging type
    root=ET.fromstring(pom)
    packaging=root.findtext('m:packaging',default='jar',namespaces=ns)
    ext='aar' if (t=='aar' or packaging=='aar') else 'jar'
    try:
        data=get(g,a,v,ext)
    except Exception:
        ext='jar' if ext=='aar' else 'aar'; data=get(g,a,v,ext)
    (OUT/f"{a}-{v}.{ext}").write_bytes(data)
    print(g,a,v,ext,len(data))
    deps=root.find('m:dependencies',ns)
    if deps is not None:
        for d in deps.findall('m:dependency',ns):
            scope=d.findtext('m:scope',default='compile',namespaces=ns)
            if scope in ('test','provided','system'): continue
            if d.findtext('m:optional',default='false',namespaces=ns)=='true': continue
            dg=d.findtext('m:groupId',namespaces=ns); da=d.findtext('m:artifactId',namespaces=ns)
            dv=d.findtext('m:version',namespaces=ns); dt=d.findtext('m:type',default='jar',namespaces=ns)
            if dv and not dv.startswith('$'):
                queue.append((dg,da,dv,dt))
print('total',len(seen))
