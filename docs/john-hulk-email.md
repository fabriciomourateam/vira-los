# John Hulk: roteiro diário por e-mail

O modo é desativado por padrão. Com ele ligado, somente as execuções automáticas geram sete slides em texto e enviam ao endereço configurado. A geração manual e o agendamento dos outros conteúdos não mudam.

## Ativação após revisão
1. Configure um remetente verificado no Resend e uma chave com permissão só de envio.
2. Crie uma chave aleatória exclusiva do cron e configure `JOHN_HULK_EMAIL_CRON_KEY` nos segredos do GitHub Actions e do Fly.io. O fluxo antigo continua usando `DAILY_CRON_SECRET`, sem alterações.
3. No Fly.io, configure `JOHN_HULK_EMAIL_API_KEY`, `JOHN_HULK_EMAIL_FROM`, `JOHN_HULK_EMAIL_TO` e, por último, `JOHN_HULK_EMAIL_MODE=true`. Não passe credenciais em logs, commits ou no chat.
4. Confirme que o diretório de dados está no volume persistente. A rotina grava o roteiro antes de enviar e guarda a confirmação do provedor por data de Brasília. A tentativa de reserva pode reenviar a mesma solicitação de forma idempotente, sem gerar outro roteiro.
5. Após o deploy, inicie o workflow de John Hulk uma vez e confira a execução e o e-mail recebido. Rode novamente no mesmo dia para conferir que não há duplicata. Sem Reel novo apto, não há envio.

Para interromper e-mails, desative o workflow diário ou desligue o modo e confirme que o cron anterior não voltará a gerar imagens. Não desative a geração manual como forma de parar só os e-mails.
