# 2026 연구실 송년회 앱 (v0.3.1)

## 진행 방식 (회의 결정 반영)
- 경매는 **라이브만**, 한 점씩 진행합니다. 화면 카운트다운은 없고 사회자가 카운트다운한 뒤 진행자가 **낙찰 확정**을 누릅니다.
- 순서: 경매 절반 → 퀴즈 → 나머지 경매. 진행자가 퀴즈를 시작하거나 경매 품목을 열면 참가자 폰과 프로젝터 화면이 자동으로 전환됩니다.
- 퀴즈는 문제마다 **가장 빨리 맞힌 3명(1~3등)** 을 기록하고, 3명이 차면 자동 마감됩니다. 문제당 **답은 한 번만** 제출합니다.
- 낙찰 금액은 행사 후 계좌이체로 정산합니다. 결과 CSV에 낙찰자별 합계가 들어 있습니다.

## 데이터 파일과 개인정보 (중요)
실제 명단·소장품·퀴즈 CSV(`people.csv`, `items.csv`, `quiz.csv`)는 **Git에 커밋하지 않습니다.** `.gitignore`가 `data/*.csv`를 막고 있고, 저장소에는 샘플만 `data/sample/`에 들어 있습니다.

앱은 각 CSV를 아래 순서로 찾아 처음 발견한 것을 씁니다. 시작할 때 터미널과 배포 로그에 `데이터 읽는 중: 경로`로 어떤 파일을 읽었는지 출력됩니다.
1. 환경변수 `DATA_DIR`이 가리키는 폴더
2. `/etc/secrets/` (Render Secret Files)
3. `data/` (내 컴퓨터에서 실제 CSV를 테스트할 때, 커밋되지 않음)
4. `data/sample/` (샘플)

## 실행 (노트북/PC)
- Windows PowerShell: `npm.cmd install` 후 `$env:ADMIN_KEY="비밀번호"; $env:PUBLIC_URL="http://내IP:3000"; npm.cmd start`
- Mac: `npm install` 후 `PUBLIC_URL=http://내IP:3000 ADMIN_KEY=비밀번호 npm start`
- 참가자 `/` · 프로젝터 `/screen` · 진행자 `/admin?key=비밀번호`
- 실제 데이터로 테스트하려면 CSV를 `data/` 폴더에 넣으세요. 진행 상태는 `data/state.json`에 저장되며, 데이터를 바꾼 뒤에는 이 파일을 지우고 시작합니다.

## 클라우드 배포 (Render, Secret Files 방식)
1. GitHub **Private** 저장소에 이 프로젝트를 올립니다. (샘플 CSV와 소장품 사진 `public/img/`는 올라가도 됩니다. 사람 얼굴이 나온 사진은 제외하세요.)
2. Render에서 New → Blueprint → 저장소 선택 → `ADMIN_KEY`(기본값 `admin1234`가 아닌 값) 입력 → Apply
3. 서비스 → Environment → Secret Files → `+ Add Secret File`로 3개를 추가합니다. 파일명은 정확히 아래와 같아야 합니다.
   - `people.csv` / `items.csv` / `quiz.csv` (내용은 메모장에서 CSV를 열어 전체 복사해 붙여넣기)
   - Secret Files는 텍스트 파일만 가능하고, 서비스당 전체 크기 1MB 이하입니다. 저장하면 자동으로 다시 배포됩니다.
4. 배포 로그에 `데이터 읽는 중: /etc/secrets/people.csv` 등이 보이는지 확인합니다.
5. `https://주소/reset?key=비밀번호&confirm=yes`를 한 번 열어 상태를 새 데이터로 초기화합니다. (이미 저장된 상태가 있으면 CSV를 바꿔도 반영되지 않기 때문입니다)
6. 데이터가 바뀌면 Secret File 내용을 수정 → 재배포 → 다시 `/reset`.
7. `/screen`의 QR은 배포 주소로 자동 생성됩니다. 행사 10분 전에 `/healthz`를 열어 서버를 깨워두세요.
8. 행사가 끝나면 결과 CSV를 내려받고, Render 서비스와 데이터베이스, GitHub 저장소를 삭제하세요. (명단이 DB에도 저장됩니다)

## 데이터 양식
- `items.csv`: 시작가와 입찰 단위는 기증자가 구글 폼에서 입력한 값을 씁니다.
- `quiz.csv`: 유형은 객관식 / OX / 단답형. 단답형 정답은 `정답번호` 칸에 텍스트로, 여러 개는 `|`로 구분. `제한시간(초)`를 비우면 시간제한 없이 진행자가 마감합니다.
