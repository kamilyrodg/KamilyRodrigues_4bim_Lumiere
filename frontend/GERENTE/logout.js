const apiBaseLogout = (
    window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1'
) && window.location.port !== '3000'
    ? `${window.location.protocol}//${window.location.hostname}:3000`
    : '';

document.addEventListener('click', async evento => {
    const linkSair = evento.target.closest('a.sair');
    if (!linkSair || linkSair.dataset.encerrandoSessao === 'true') return;

    evento.preventDefault();
    linkSair.dataset.encerrandoSessao = 'true';

    try {
        const resposta = await fetch(`${apiBaseLogout}/api/autenticacao/logout`, {
            method: 'POST',
            credentials: 'include'
        });

        if (!resposta.ok) {
            throw new Error('Não foi possível encerrar a sessão. Tente novamente.');
        }

        window.location.assign(linkSair.href);
    } catch (erro) {
        delete linkSair.dataset.encerrandoSessao;
        console.error('Erro ao sair da conta:', erro);
        window.alert(erro.message || 'Não foi possível sair da conta. Verifique sua conexão.');
    }
});
