# fbx2json

Offline FBX Animation Inspector & Converter. Jediný soubor **`dist/fbx2json.html`** otevřený přes `file://`.
Načte FBX (binární i ASCII, Mixamo s geometrií i *Without Skin*), ukáže kostru a animace, přehraje je ve 3D
a vyexportuje vlastní JSON formát **UniversalAnimation**, nezávislý na Three.js. Vše běží lokálně v prohlížeči,
nic se nikam neodesílá.

Three.js r187 (FBXLoader, SkeletonUtils, OrbitControls, fflate) je v HTML zabudovaný, žádné CDN ani server.

## Použití

1. Otevřít `dist/fbx2json.html` v prohlížeči (dvojklik).
2. Přetáhnout FBX do okna nebo „Otevřít FBX“.
3. Zkontrolovat kostru, animace a náhled (zelená = FBX přes three.js, červená = JSON přes referenční přehrávač).
4. „Ověřit převod“ porovná světové pozice a rotace všech kostí FBX vs. JSON.
5. Exportovat: kompletní JSON / každá animace zvlášť / jen skeleton / animace bez skeletonu.
6. „Načíst JSON“ nahraje exportovaný soubor zpět, přehraje ho a ověří proti načtenému FBX.

Další FBX lze načíst bez obnovení stránky. Klipy bez pohybu (Mixamo přidává jednosnímkový „Take 001“)
jsou v seznamu, ale ve výchozím stavu se neexportují. Obecné názvy klipů („mixamo.com“, „Take 001“)
se nahrazují názvem souboru; název pro export lze přepsat v tabulce.

## Formát UniversalAnimation (verze 1)

```jsonc
{
  "format": "UniversalAnimation", "version": 1, "generator": "fbx2json 1.0",
  "source": { "format": "FBX", "file": "Walk.fbx", "application": "Mixamo", "upAxis": 1, "unitScaleFactor": 1, "timeMode": 6, ... },
  "coordinateSystem": {
    "handedness": "right", "up": "+Y", "forward": "+Z", "left": "+X", "units": "meter",
    "quaternion": "[x,y,z,w], Hamilton, unit length", "matrices": "column-major 4x4, column vectors",
    "localTransform": "T * R * S", "world": "parentWorld * local",
    "interpolation": "position/scale linear, rotation slerp, values held outside the key range"
  },
  "skeleton": {
    "name": "MixamoSkeleton", "rootBone": 0,
    "bones": [{
      "id": 1, "name": "mixamorig:Spine", "parent": 0, "children": [2],
      "position": [x,y,z], "rotation": [x,y,z,w], "scale": [x,y,z],   // výchozí lokální transformace
      "bindPose": [16],            // světová matice kosti v bind póze (column-major)
      "inverseBindMatrix": [16],   // její inverze
      "bindPoseSource": "skin"     // "skin" = ze skinu FBX, "rest" = dopočteno z výchozí pózy (FBX bez geometrie)
    }]
  },
  "animations": [{
    "name": "Walk", "duration": 1.0, "fps": 30, "fpsSource": "keys", "frames": 31,
    "tracks": [{ "bone": 0, "boneName": "mixamorig:Hips", "property": "position" | "rotation" | "scale",
                 "interpolation": "linear", "times": [0, 0.0333, ...], "values": [[...], ...] }],
    "rootMotion": { ... }   // jen když root motion není „součást animace“
  }]
}
```

- Kosti jsou seřazené tak, že rodič je vždy před potomkem (`parent < id`), `parent = -1` je kořen.
- Každá stopa má vlastní `times`. Exportují se původní klíče z FBX, žádné převzorkování na pevné FPS.
  (FBXLoader slučuje časy os X/Y/Z jedné rotace a převádí Eulerovy úhly na kvaterniony; jinak jde o klíče souboru.)
- `fps` se bere z rozestupu klíčů, když jsou pravidelné (`fpsSource: "keys"`), jinak z TimeMode souboru (`"file"`).
- Kvaterniony v jedné stopě mají souvislé znaménko (žádné skoky přes polokouli).
- Export „animace bez skeletonu“ místo `skeleton` obsahuje `skeletonRef` (název, počet a názvy kostí) pro kontrolu,
  že k animaci patří správný skeleton.

### Souřadnicový systém a převod

Cíl: pravotočivý, +Y nahoru, postava hledí do +Z, její levá strana je +X, metry. Převod nemění znaménka os,
skládá transformace:

1. FBXLoader otáčí Z-up soubory do Y-up rotací kořenové skupiny. Tato rotace a všechny transformace nad nejvyšší kostí
   (např. uzel Armature) tvoří matici A, která se zapeče do kořenové kosti: `L_root' = A · L_root`.
2. Jednotky: `UnitScaleFactor` (cm na jednotku souboru) a rovnoměrné měřítko z A se aplikují na všechny translace.
   Rovnoměrné měřítko komutuje s rotací, takže to je totéž jako zmenšit celou kostru.
3. Volitelné otočení kolem +Y (M) se aplikuje konjugací na každou kost: `L' = M · L · M⁻¹`, tedy `world' = M · world · M⁻¹`.

### Root motion

- **součást animace** (výchozí): pohyb zůstává v poziční stopě kořenové kosti, tak jak je v FBX.
- **samostatně**: posun kořenové kosti vůči prvnímu klíči (osy X, Z nebo X, Y, Z) se přesune do `rootMotion`
  `{ mode, bone, axes, times, values }`. Stopa kosti si na těchto osách nechá hodnotu prvního klíče, takže se pohyb
  nepočítá dvakrát. Engine: `pozice kořene = stopa + rootMotion`.
- **odstranit (na místě)**: jako „samostatně“, ale posun se zahodí; `rootMotion.total` uvádí celkový odebraný posun.

## Referenční přehrávač pro engine

`src/player.js` je čistý JavaScript bez Three.js: `sampleTrack`, `poseAt`, `worldMatrices`, `skinMatrices`.
Stejný kód vyhodnocuje červenou kostru v náhledu a ověření převodu, lze ho zkopírovat do Vanilla JS/WebGL enginu.

## Vývoj

```
npm install
npm run build        # -> dist/fbx2json.html (minifikovaný)
npm run build:dev    # neminifikovaný, pro ladění
npm test             # headless Chrome přes file://, potřebuje: pip install playwright; CHROME=/cesta/k/chrome
```

- `src/app.js` UI, náhled, export · `src/convert.js` převod · `src/player.js` referenční přehrávač · `src/verify.js` ověření
- `src/vendor/FBXLoader.js` kopie z three.js r187 se dvěma opravami označenými `fbx2json patch`:
  zpřístupnění surového stromu FBX (TimeMode, osy, jednotky) a oprava Z-up rotace, která přepisovala transformaci
  jediného kořenového uzlu (Armature).
- `test/run_tests.py` akceptační testy: pro každý FBX v `sample/` a `test/fixtures/` ověří převod ve třech nastaveních,
  exportuje JSON, načte ho zpět přes UI a porovná. U generovaného souboru porovná i s pozicemi spočtenými nezávisle v Pythonu.
- `test/make_test_fbx.py` generuje ASCII FBX: Z-up, cm, uzel Armature s vlastní transformací, kostra bez meshe,
  2 klipy, nepravidelné časy klíčů, rotace přes 180°, scale stopa.

## Stav

| Priorita | Funkce | Stav |
|---|---|---|
| P0 | načtení FBX, inspector, skeleton, animace, JSON export | hotovo |
| P1 | 3D náhled, timeline, vizualizace kostry, kontrola transformací (ověření FBX vs. JSON) | hotovo |
| P2 | root motion, samostatný export klipů | hotovo |
| P2 | mapování kostí, retargeting Mixamo → MakeHuman | další krok |
