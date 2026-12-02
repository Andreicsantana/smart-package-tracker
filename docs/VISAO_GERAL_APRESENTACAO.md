# SmartPack — Visão Geral para Apresentação

## 1. O que é o projeto
Sistema embarcado de rastreabilidade para embalagens reutilizáveis de produtos frágeis. Um módulo removível com ESP32 acompanha a caixa durante o transporte, registra impactos, inclinação, temperatura e umidade com data/hora, salva tudo localmente em cartão microSD e envia para a nuvem para consulta da empresa e do cliente via número do pedido ou QR Code.

---

## 2. Tecnologias utilizadas e por quê

### Hardware (Módulo Embarcado)
- **ESP32 DevKit V1:** microcontrolador com Wi-Fi integrado, duas interfaces I²C/SPI e memória flash suficiente para rodar a lógica dos sensores, servidor web local de configuração e envio HTTPS sem precisar de módulos externos de rede.
- **MPU6050 (Acelerômetro e Giroscópio, I²C `0x69`):** escolhido por medir aceleração nos 3 eixos e inclinação em tempo real. Configurado em faixa `±8g` e leitura a `50 Hz` (`20 ms`) para não saturar nem perder impactos rápidos (que duram `10–30 ms`). Pino `AD0` ligado em `3V3` para não colidir no barramento I²C com o relógio (`0x68`).
- **DHT11 (Temperatura e Umidade, `GPIO 4`):** sensor digital simples de 1 fio para monitorar condições ambientais dentro da caixa a cada `2 s`.
- **RTC DS3231 (Relógio de Tempo Real, I²C `0x68`):** mantém data e hora com bateria própria mesmo quando a caixa está sem internet, garantindo carimbo de tempo confiável nos registros.
- **Módulo microSD SPI (cartão 32 GB FAT32):** contingência offline obrigatória — toda entrega gera um arquivo `/pedidos/<PEDIDO>.csv` no cartão, garantindo que nenhum dado seja perdido se o Wi-Fi cair.
- **LED (`GPIO 26`) e Buzzer (`GPIO 27`):** sinalização física imediata no local apenas em ocorrências críticas.

### Software (Firmware, API e Frontend)
- **Firmware em C++ (Arduino Core ESP32):** sem bibliotecas pesadas externas para sensores (leitura direta via `Wire.h` e pulso nativo no `GPIO 4`), usando `SdFat` para o microSD, `Preferences` para salvar Wi-Fi na flash e `HTTPClient` + `WiFiClientSecure` para envio HTTPS.
- **Wi-Fi em modo `WIFI_AP_STA`:** permite ao entregador/operador conectar na rede própria do ESP32 (`SmartPack-ESP32`, `192.168.4.1`) para escolher o Wi-Fi 2,4 GHz disponível e iniciar/finalizar entregas, enquanto o módulo se conecta à internet ao mesmo tempo.
- **API Serverless + Persistência (`Netlify Functions` + `@netlify/blobs`):** escolhida por ser gratuita, escalável, já entregar HTTPS nativo (necessário para acesso público e QR Code) e dispensar manutenção de servidor separado. Também existe uma versão local equivalente em **Node.js 22 + SQLite** (`api/`) para testes offline em rede local.
- **Frontend em HTML, CSS e JavaScript puro (ES Modules):** sem frameworks (React/Tailwind) e sem dependência de CDN externa (incluindo `qrcode.min.js` local), garantindo carregamento rápido no celular do cliente e compatibilidade caso seja servido pelo próprio ESP32.

---

## 3. Fluxo completo até o cliente

```text
[Sensores: MPU6050 + DHT11 + DS3231]
                │
                ▼
         [ESP32 Processa]
   ├──► Grava no microSD (/pedidos/PED-XXXX.csv)  <-- Sempre (funciona offline)
   ├──► Aciona LED + Buzzer                       <-- Apenas se impacto CRITICO (> 3,20 g)
   └──► Envia via Wi-Fi (HTTPS POST)
                │
                ▼
[API Netlify Functions (/api/telemetry, /api/eventos)]
                │
                ▼
     [Banco (@netlify/blobs)]
       salvo por pedido_id
                │
                ▼
[Site Público (https://smartpack-esp32.netlify.app)]
   ├──► Operação: consulta por número do pedido (ao vivo se em trânsito; congelado se finalizado)
   ├──► Relatório: KPIs, gráficos de ocorrências/impactos, linha do tempo, CSV e PDF
   └──► Etiqueta QR: gera QR Code apontando para /relatorio?id=PED-XXXX
```

### Passo a passo da operação
1. **Início da entrega:** pelo painel do dispositivo (`http://192.168.4.1`), o operador informa o número do pedido (ex.: `PED-0001`) e inicia o monitoramento.
2. **Durante o trajeto:**
   - **Impacto leve** (`0,25 g < |a − 1| <= 1,20 g`): salvo para auditoria (`INFO`), sem alarme.
   - **Impacto moderado** (`1,20 g < |a − 1| <= 2,20 g`): salvo em destaque (`ALERTA`), sem alarme.
   - **Impacto crítico** (`|a − 1| > 2,20 g`, ou seja `> 3,20 g`): salvo como `CRITICO`, aciona LED + Buzzer e envia imediatamente.
   - **Inclinação** (`> 40°` por mais de `2 s`), **Temperatura** (`> 30 °C`) e **Umidade** (`> 75 %`): registrados como `ALERTA`; variações normais de temperatura (`>= 1 °C`) e umidade (`>= 3 %`) são registradas como `INFO`.
3. **Finalização:** ao encerrar a entrega no dispositivo, o status passa para finalizada e o site congela as leituras até aquele momento.
4. **Consulta do cliente:** o cliente acessa `https://smartpack-esp32.netlify.app`, digita o código do pedido ou escaneia o QR Code da etiqueta para visualizar o histórico, gráficos e baixar o relatório em PDF/CSV.

---

## 4. Limitações atuais e melhorias futuras

- **Alimentação e autonomia:** uso de bateria recarregável dedicada com monitoramento de nível de carga e modos de *deep sleep* entre coletas para durar rotas longas.
- **Geolocalização (GPS):** adicionar módulo GPS (ou capturar a localização pelo app do entregador) para saber *onde* ocorreu cada impacto, não apenas *quando*.
- **Sincronização em lote do microSD:** implementar envio retroativo automático das linhas do `.csv` do cartão caso uma entrega inteira tenha sido feita sem sinal de internet.
- **Integração automática com app de entregas:** substituir a tela manual `192.168.4.1` por integração via Bluetooth (BLE) ou API com o aplicativo do entregador para vincular vários pedidos de uma mesma rota automaticamente.
- **Segurança:** adicionar autenticação por token entre o ESP32 e a API, além de token/hash no link do QR Code para evitar enumeração sequencial de pedidos.
