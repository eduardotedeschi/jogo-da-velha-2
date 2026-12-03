# Jogo da Velha 2 online

Jogo da Velha 2 (Ultimate Tic-Tac-Toe) para duas pessoas. O servidor valida as jogadas e o navegador atualiza a partida pela API.

## Executar no computador

É necessário ter Node.js 18 ou superior. Para confirmar que o terminal reconhece Node.js e npm:

```powershell
node --version
npm --version
```

Se o PowerShell disser que `node` ou `npm` não é reconhecido, feche e reabra o terminal do VS Code. Se continuar, confirme que o Node está em `C:\Program Files\nodejs` e adicione essa pasta ao `PATH` do usuário:

```powershell
$nodePath = 'C:\Program Files\nodejs'
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if (($userPath -split ';') -notcontains $nodePath) {
    [Environment]::SetEnvironmentVariable('Path', "$userPath;$nodePath", 'User')
}
```

Feche e reabra o VS Code depois de alterar o `PATH`, e repita os comandos de versão.

Na pasta do projeto, instale as dependências e inicie o servidor:

```powershell
npm install
npm start
```

Abra <http://localhost:3000>. Para jogar contra outra pessoa, abra o endereço em duas abas ou navegadores. Quem criar a sala pode compartilhar o link ou o código de cinco caracteres.

O modo local guarda as salas na memória; não precisa de Redis. Para executar os testes:

```powershell
npm test
```

## Publicar na Vercel

A aplicação usa arquivos estáticos para a interface, uma Vercel Function para as ações do jogo e Redis para compartilhar as salas entre instâncias. Crie primeiro um banco Redis compatível com a API REST da Upstash. A conta gratuita da Upstash pode ter limites de uso; consulte os preços e limites atuais antes de publicar para muitas pessoas.

### 1. Envie o projeto para um repositório GitHub

Se o projeto ainda não estiver no GitHub:

1. Crie um repositório novo no GitHub.
2. Envie para ele os arquivos deste projeto. Não envie `node_modules`, `.venv` nem credenciais.
3. Confirme que `package.json`, `vercel.json`, `api/`, `server/` e `public/` aparecem na raiz do repositório.

### 2. Crie o Redis na Upstash

1. Acesse <https://console.upstash.com/> e crie uma conta ou entre na sua conta.
2. Crie um banco **Redis**. Escolha uma região próxima do projeto na Vercel, se possível.
3. Abra os detalhes do banco e copie a **REST URL** e o **REST Token**. Não use a URL de conexão TCP.
4. Guarde esses valores em local seguro. Eles são senhas: não os publique nem os coloque no código ou no GitHub.

### 3. Importe o repositório na Vercel

1. Acesse <https://vercel.com/> e entre na sua conta.
2. Selecione **Add New → Project** e importe o repositório do GitHub.
3. Mantenha a raiz do projeto como diretório raiz. A configuração existente em `vercel.json` define `public/` como saída estática e `api/game.js` como função.
4. Antes de publicar, abra **Environment Variables** e adicione:

   | Nome | Valor |
   | --- | --- |
   | `UPSTASH_REDIS_REST_URL` | REST URL copiada da Upstash |
   | `UPSTASH_REDIS_REST_TOKEN` | REST Token copiado da Upstash |

5. Selecione os ambientes nos quais quer usar cada variável (pelo menos **Production**; selecione também **Preview** se quiser testar previews).
6. Selecione **Deploy** e aguarde a conclusão.

Não é necessário configurar comando de build: o frontend é HTML, CSS e JavaScript sem etapa de compilação. Também não é necessário iniciar `server/index.js` na Vercel; a função `api/game.js` atende a API.

### 4. Confira a publicação

1. Abra o domínio informado pela Vercel. A página do jogo deve aparecer.
2. Em **Criar sala**, crie uma partida.
3. Abra o link de convite em outro navegador, outro perfil ou uma janela anônima e entre na sala.
4. Faça algumas jogadas nos dois lados. O estado deve atualizar automaticamente.
5. Se a função responder com erro de servidor, confira em **Vercel → Project → Settings → Environment Variables** se as duas variáveis estão definidas corretamente e nos ambientes certos. Depois de alterar variáveis, faça um novo deploy.

### 5. Atualizar a publicação

Com o repositório conectado, novos commits na branch de produção geram uma nova publicação automaticamente. A Vercel também cria URLs de preview para outras branches e pull requests, desde que as variáveis Redis estejam habilitadas para **Preview**.

## Comportamento e limitações

- O navegador consulta a API aproximadamente a cada 1,2 segundo; as atualizações não são instantâneas como WebSocket.
- O Redis compartilha o estado entre instâncias da Vercel. As variáveis REST da Upstash são obrigatórias na publicação.
- Cada jogador com a página aberta faz consultas frequentes, e cada consulta usa o Redis. Monitore o consumo e os limites da sua conta Upstash, sobretudo se deixar partidas abertas por muito tempo ou tiver muitos jogadores.
- As salas expiram após 24 horas sem atualização no Redis. Se um jogador ficar ausente por mais de 60 segundos, a sala é encerrada quando alguém tentar retomá-la.
- O servidor valida turno, tabuleiro obrigatório, casa livre e regras de vitória. O navegador não decide o resultado.
- A API usa um bloqueio Redis curto para serializar alterações simultâneas na sala.

## Testes

```powershell
npm test
```

- `test/game.test.js`: regras, vitórias, empates e 3.000 partidas aleatórias verificando invariantes.
- `test/api.test.js`: criação e entrada em salas, jogadas, estado compartilhado, concorrência, reconexão, expiração e comandos do adaptador Redis.
- `test/server.test.js`: servidor local real, protocolo WebSocket de compatibilidade e entrega dos arquivos estáticos.

## Estrutura

```text
api/game.js          Função HTTP usada na Vercel com Redis
public/              Interface HTML, CSS e JavaScript
server/game.js       Regras puras do jogo
server/game-api.js   API e armazenamento Redis/memória
server/rooms.js      Regras das salas e partidas
server/index.js      Servidor local para desenvolvimento e testes
test/                Testes automatizados
vercel.json          Saída estática e configuração da função
```
