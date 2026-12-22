#!/usr/bin/env bash
# Exercise the unchanged production entrypoint. Nothing is published to a host port.
set -euo pipefail
engine=${ENGINE:-docker}
image=${1:?supply the local Studio image}
name="vizzy-replace-$$-$RANDOM"
db="$name-db"
database=rehearsal
storage=()
mount=(-v "$name-local:/app/data/assets")
cleanup(){
    "$engine" rm -f "$name-a" "$name-b" >/dev/null 2>&1 || true
    "$engine" rm -fv "$name-s3" >/dev/null 2>&1 || true
    "$engine" volume rm "$name-library" "$name-local" >/dev/null 2>&1 || true
    "$engine" rm -fv "$db" >/dev/null 2>&1 || true
}
trap cleanup EXIT
"$engine" run --name "$db" -d docker.io/library/mongo:7.0.50 --replSet upgrade --bind_ip_all --setParameter ttlMonitorEnabled=false >/dev/null
mongo(){ "$engine" exec "$db" mongosh --quiet "$database" --eval "const eq=(expected,value)=>{if(expected!==value)throw Error('Expected '+expected+', got '+value)}; $1"; }
for i in {1..50}; do
    if mongo 'db.hello()' >/dev/null 2>&1;then break;fi
    sleep 1
done
mongo 'rs.initiate({_id:"upgrade",members:[{_id:0,host:"localhost:27017"}]})'
for i in {1..40}; do
    if mongo 'if(!db.hello().isWritablePrimary)quit(1)';then break;fi
    sleep 1
done
mongo '
const projectId=new ObjectId(), head=new ObjectId(), saved=new ObjectId();
const layout={columns:2,rows:1,screenWidth:1920,screenHeight:1080};
const content={slides:[{id:"a",name:"A",order:0,layers:[{type:"background",backgroundType:"waves",speedFactor:2,config:{visible:true}}]}]};
db.projects.insertOne({_id:projectId,_version:2,name:"test",createdAt:1,defaultStageId:"main",stages:[{id:"main",name:"Main",order:0,layout,headCommitId:head,publishedCommitId:head}]});
for(const id of [head,saved]) db.commits.insertOne({_id:id,_version:3,projectId,createdAt:1,stageId:"main",isMutableHead:id===head,isAutoSave:false,content});
db.user.insertOne({email:"existing@example.test",role:"admin",name:"test"});
db.config.insertMany(Object.entries({"bootstrap.completedAt":new Date().toISOString(),"smtp.host":"localhost","smtp.port":1025,"smtp.from":"admin@example.test","smtp.user":"test","smtp.pass":"test"}).map(([key,value])=>({key,value,version:1,encrypted:false})));
db.audits.createIndex({expireAt:1},{name:"audits_expireAt_ttl",expireAfterSeconds:0});'
start(){
    local label=$1 port=$2
    local flags=()
    if [[ "$engine" == podman ]];then flags+=(--replace);fi
    "$engine" run "${flags[@]}" --name "$name-$label" --network "container:$db" -d \
        -e "SERVER_DATABASE_URL=mongodb://127.0.0.1:27017/$database?directConnection=true" \
        "${storage[@]}" "${mount[@]}" -e SERVER_CONFIG_ENCRYPTION_KEY=ci-test-config-key -e SERVER_AUTH_SECRET=00000000000000000000000000000000 \
        -e VITE_BASE_URL=https://test.imperial.ac.uk -e VIZZY_CLUSTER_HOST=127.0.0.1 \
        -e VIZZY_CLUSTER_BIND=127.0.0.1 -e VIZZY_NODE_ID="$label" -e PORT="$port" "$image" >/dev/null
}
probe(){
    local target=$1 expected=$2
    "$engine" exec "$name-$target" bun -e '
    const expected=process.argv.at(-1);
    for(let i=0;i<75;i++){
      const r=await fetch("http://127.0.0.1:"+process.env.PORT+"/api/ready").catch(()=>null);
      const state=await r?.json();
      if(state?.status===expected && r.status===(expected==="ready"?200:503))process.exit(0);
      if(state?.status==="startup"||state?.status==="ready")break;
      await Bun.sleep(500);
    }
    process.exit(1)' "$expected" || { "$engine" logs --tail 40 "$name-$target";return 1; }
}
start a 3000
start b 3001
probe a ready & a=$!
probe b ready & b=$!
wait "$a"
wait "$b"
mongo '
eq(1,db.vizzyInstallation.countDocuments({phase:"ready",version:7}));
eq(0,db.vizzyEditingHolds.countDocuments());
eq(1,db.config.countDocuments({key:"auth.allowedDomains",value:["imperial.ac.uk"]}));
const stage=db.projects.findOne({}).stages[0];
eq(1,db.commits.countDocuments({_id:stage.publishedCommitId,legacyPublishedFrom:String(stage.headCommitId),isMutableHead:false,releaseNumber:1,"content.slides.layers.type":"background"}));
eq(1,db.commits.countDocuments({isMutableHead:true,contentRevision:1,"content.slides.program.style":"waves"}));
eq(0,db.audits.getIndexes().filter(i=>i.expireAfterSeconds!==undefined).length);
db.config.updateOne({key:"auth.allowedDomains"},{$set:{value:[]}});'
"$engine" stop -t 30 "$name-b" "$name-a" >/dev/null
replace(){
    if [[ "$engine" != podman ]];then "$engine" rm -f "$name-a" >/dev/null;fi
    start a 3000
    probe a "$1"
    "$engine" stop -t 30 "$name-a" >/dev/null
}
# A replacement with an empty container filesystem must stay unavailable.
mount=()
replace startup
mount=(-v "$name-local:/app/data/assets")
replace ready
# Rehearse the forward transition from an earlier V2 database with a recorded destination.
mongo 'db.vizzyInstallation.updateOne({_id:"studio"},{$set:{version:1,target:1}})'
replace ready
mongo 'eq(1,db.vizzyInstallation.countDocuments({phase:"ready",version:7,target:7}));eq(1,db.config.countDocuments({key:"auth.allowedDomains",value:[]}));eq(1,db.commits.countDocuments({contentRevision:1}));db.vizzyEditingHolds.insertOne({_id:"editing",reason:"offline-upgrade-test"})'
replace startup
mongo 'db.vizzyEditingHolds.deleteMany({});eq(1,db.commits.countDocuments({legacyPublishedFrom:{$exists:true}}));db.releaseSequences.renameCollection("savedCounters")'
replace startup
mongo 'db.savedCounters.renameCollection("releaseSequences");db.commits.updateOne({isMutableHead:true},{$set:{_version:4}})'
replace startup
mongo 'eq(4,db.commits.findOne({isMutableHead:true})._version)'
echo "PASS concurrent first upgrade, frozen publication, replacement, explicit registration, maintenance, counter and future schema gates"

# A separate main-era database has an on-disk library and no destination marker.
# Share the private network namespace so neither S3 nor Mongo needs a host port.
database=legacyS3
mount=()
"$engine" run -d --name "$name-s3" --network "container:$db" \
    -e AWS_ACCESS_KEY_ID=fixture -e AWS_SECRET_ACCESS_KEY=fixture-secret \
    docker.io/chrislusf/seaweedfs:4.58 mini -dir=/data -ip.bind=0.0.0.0 -admin.ui=false -bucket=vizzy-audit >/dev/null
for i in {1..60}; do
    if "$engine" exec "$db" bash -c 'echo > /dev/tcp/127.0.0.1/8333' 2>/dev/null; then break;fi
    sleep 1
done
storage=(-e VIZZY_S3_ENDPOINT=http://127.0.0.1:8333 -e VIZZY_S3_BUCKET=vizzy-audit
         -e VIZZY_S3_ACCESS_KEY=fixture -e VIZZY_S3_SECRET_KEY=fixture-secret)
mongo 'db.assets.insertOne({_version:1,projectId:new ObjectId(),public:true,url:"photo.png",name:"photo.png",mimeType:"image/png",sizes:[16],createdAt:1})'
replace startup
mongo 'eq(0,db.config.countDocuments({key:"storage.destination"}));eq(1,db.vizzyInstallation.countDocuments({phase:"blocked",pendingDestination:/^s3:/}))'
# 32 x 12 PNG. Only the original is mounted, so the gateway must regenerate the WebP.
original='iVBORw0KGgoAAAANSUhEUgAAACAAAAAMCAIAAACMdijuAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAIElEQVQ4jWP4z8BAU8QwagHDaBAxjKai/6MZjQF/GAAATRV+kGnqNo4AAAAASUVORK5CYII='
"$engine" volume create "$name-library" >/dev/null
"$engine" run --rm --entrypoint bun -v "$name-library:/app/data/assets" "$image" \
    -e 'await Bun.write("/app/data/assets/photo.png",Buffer.from(process.argv.at(-1),"base64"))' "$original"
# A completed video can lack a poster. A failed legacy transcode may only have the raw file.
"$engine" run --rm --entrypoint sh -v "$name-library:/library" "$image" -ec \
    'container-start.sh install-ffmpeg
    "$FFMPEG_PATH" -v error -f lavfi -i color=size=64x48:duration=1 -c:v libx264 /library/movie.mp4'
"$engine" run --rm --entrypoint bun -v "$name-library:/library" "$image" \
    -e 'await Bun.write("/library/failed_raw.mov",Bun.file("/library/movie.mp4"))'
mongo '
const video={_version:1,mimeType:"video/mp4",public:true,projectId:new ObjectId(),createdAt:1};
db.assets.insertMany([{...video,url:"movie.mp4",name:"Movie",size:999999,previewUrl:"movie.jpg"},
    {...video,url:"failed.mp4",name:"Recover",mediaFailed:true}]);
db.jobs.insertOne({type:"process_video_asset",nodeId:"legacy",status:"failed",createdAt:new Date(),
    payload:{uploadId:"failed",sourceFilename:"failed_raw.mov",sourceExt:".mov",duration:1,numericId:1}})'
mount=(-v "$name-library:/app/data/assets" -e TMP_DIR=/app/data/assets)
if [[ "$engine" != podman ]];then "$engine" rm -f "$name-a" >/dev/null;fi
start a 3000
probe a ready
mongo '
for(let i=0;i<90&&db.assets.findOne({url:"failed.mp4"}).mediaProcessing;i++)sleep(1000);
const job=db.jobs.findOne({"payload.uploadId":"failed"});
if(job.status!=="completed")throw Error(job.status+" "+job.error);
eq(1,db.jobs.countDocuments({"payload.uploadId":"failed"}));
eq(1,db.assets.countDocuments({url:"failed.mp4",_version:2,mediaProcessing:null,mediaFailure:null,"videoOriginal.file":"failed_raw.mov"}))'
mongo 'eq(1,db.config.countDocuments({key:"storage.destination",value:/^s3:/}));eq(1,db.vizzyInstallation.countDocuments({phase:"ready",storageIdentity:{$type:"string"},pendingDestination:{$exists:false}}))'
mount=()
"$engine" stop -t 30 "$name-a" >/dev/null
"$engine" rm -f "$name-a" >/dev/null
start a 3000
probe a ready
"$engine" exec "$name-a" bun -e '
    const original=process.argv.at(-1);
    if(await Bun.file("/app/data/assets/photo.png").exists())throw Error("Old volume still mounted");
    const read=async file=>{
        const response=await fetch("http://127.0.0.1:3000/api/assets/"+file);
        if(!response.ok)throw Error(file+" HTTP "+response.status);
        return Buffer.from(await response.arrayBuffer());
    };
    if((await read("movie.jpg")).readUInt16BE(0)!==0xffd8)throw Error("Missing video poster");
    if((await read("failed.mp4")).toString("ascii",4,8)!=="ftyp")throw Error("Missing recovered movie");
    if((await read("photo.png")).toString("base64")!==original)throw Error("Different original");
    if((await read("photo_16.webp")).toString("ascii",8,12)!=="WEBP")throw Error("Missing generated variant");
' "$original"
echo "PASS legacy poster regeneration and one pooled transcode from the retained raw input"
echo "PASS automatic SeaweedFS import, missing volume refusal, variant regeneration and replacement without local files"
