const pool = require('../../db');
const crypto = require('crypto');

const LIMITE_ITENS_PEDIDO = 100;
const LIMITE_QUANTIDADE_ITEM = 999;
const LIMITE_TOTAL_CENTAVOS = 9999999999;

function campoPix(id, valor) {
    const texto = String(valor);
    const tamanho = Buffer.byteLength(texto, 'utf8');

    if (tamanho > 99) {
        throw new Error(`O campo Pix ${id} excede o tamanho permitido.`);
    }

    return `${id}${String(tamanho).padStart(2, '0')}${texto}`;
}

function crc16Pix(texto) {
    let crc = 0xFFFF;

    for (const byte of Buffer.from(texto, 'utf8')) {
        crc ^= byte << 8;

        for (let bit = 0; bit < 8; bit += 1) {
            crc = crc & 0x8000
                ? (crc << 1) ^ 0x1021
                : crc << 1;
            crc &= 0xFFFF;
        }
    }

    return crc.toString(16).toUpperCase().padStart(4, '0');
}

function normalizarNomeRecebedor(valor, limite, campo) {
    const texto = String(valor || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toUpperCase()
        .replace(/[^A-Z0-9 ]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    if (!texto || Buffer.byteLength(texto, 'utf8') > limite) {
        throw new Error(
            `${campo} Pix deve ter entre 1 e ${limite} caracteres alfanuméricos.`
        );
    }

    return texto;
}

function obterConfiguracaoPix(env = process.env) {
    const chave = typeof env.PIX_CHAVE === 'string'
        ? env.PIX_CHAVE.trim()
        : '';

    if (!chave) {
        throw new Error(
            'Configure PIX_CHAVE, PIX_NOME_RECEBEDOR e PIX_CIDADE_RECEBEDOR no .env.'
        );
    }
    if (Buffer.byteLength(chave, 'utf8') > 77) {
        throw new Error('A chave Pix configurada excede 77 bytes.');
    }

    return {
        chave,
        nomeRecebedor: normalizarNomeRecebedor(
            env.PIX_NOME_RECEBEDOR,
            25,
            'O nome do recebedor'
        ),
        cidade: normalizarNomeRecebedor(
            env.PIX_CIDADE_RECEBEDOR,
            15,
            'A cidade do recebedor'
        )
    };
}

function gerarPixCopiaECola({ pedidoId, txid: txidInformado, valor, chave, nomeRecebedor, cidade }) {
    if (!txidInformado && (!Number.isSafeInteger(Number(pedidoId)) || Number(pedidoId) < 1)) {
        throw new Error('O identificador do pedido para o Pix é inválido.');
    }

    const valorNumerico = Number(valor);
    if (!Number.isFinite(valorNumerico) || valorNumerico <= 0) {
        throw new Error('O valor do pedido para o Pix é inválido.');
    }

    const txid = txidInformado || `LUMIERE${Number(pedidoId)}`;
    if (!/^[A-Z0-9]{1,25}$/.test(txid)) {
        throw new Error('O identificador do pedido excede o tamanho permitido no Pix.');
    }

    const contaRecebedor = [
        campoPix('00', 'BR.GOV.BCB.PIX'),
        campoPix('01', chave)
    ].join('');
    const dadosAdicionais = campoPix('05', txid);
    const valorFormatado = valorNumerico.toFixed(2);
    const payloadSemCrc = [
        campoPix('00', '01'),
        campoPix('01', '11'),
        campoPix('26', contaRecebedor),
        campoPix('52', '0000'),
        campoPix('53', '986'),
        campoPix('54', valorFormatado),
        campoPix('58', 'BR'),
        campoPix('59', nomeRecebedor),
        campoPix('60', cidade),
        campoPix('62', dadosAdicionais),
        '6304'
    ].join('');

    return {
        copiaECola: `${payloadSemCrc}${crc16Pix(payloadSemCrc)}`,
        txid,
        valor: valorFormatado
    };
}

function validarId(value) {
    const texto = String(value);
    if (!/^[1-9]\d*$/.test(texto)) {
        return null;
    }

    const id = Number(texto);
    return Number.isSafeInteger(id) && id <= 2147483647 ? id : null;
}

function validarItensPedido(value, permitirVazio) {
    if (
        !Array.isArray(value) ||
        (!permitirVazio && value.length === 0) ||
        value.length > LIMITE_ITENS_PEDIDO
    ) {
        return {
            erro: value && value.length > LIMITE_ITENS_PEDIDO
                ? 'A sacola contém itens demais.'
                : 'A sacola está vazia.',
            itens: null
        };
    }

    const itens = [];
    const idsProdutos = new Set();

    for (const item of value) {
        const produtoId = item && validarId(item.produtoId);
        const quantidade = item && item.quantidade;

        if (
            !produtoId ||
            !Number.isSafeInteger(quantidade) ||
            quantidade < 1 ||
            quantidade > LIMITE_QUANTIDADE_ITEM ||
            idsProdutos.has(produtoId)
        ) {
            return {
                erro: 'Confira os produtos e as quantidades da sacola.',
                itens: null
            };
        }

        idsProdutos.add(produtoId);
        itens.push({ produtoId, quantidade });
    }

    return { erro: null, itens };
}

async function consultarProdutos(cliente, itens, bloquearAtualizacoes) {
    const resultado = await cliente.query(
        `SELECT
            p.id,
            p.nome,
            p.preco,
            p.imagem,
            CASE
                WHEN p.status_produto <> 'ativo' THEN p.status_produto
                WHEN p.categoria_id = 5 AND EXISTS (
                    SELECT 1
                    FROM kits_produto rel
                    INNER JOIN produtos componente
                        ON componente.id = rel.produto_id
                    WHERE rel.kit_id = p.id
                      AND componente.status_produto <> 'ativo'
                ) THEN 'esgotado'
                ELSE 'ativo'
            END AS status_produto
         FROM produtos p
         WHERE p.id = ANY($1::INTEGER[])
         ORDER BY p.id${bloquearAtualizacoes ? ' FOR SHARE' : ''}`,
        [itens.map(item => item.produtoId)]
    );

    if (resultado.rowCount !== itens.length) {
        return {
            erro: 'Um ou mais produtos não estão mais disponíveis.',
            itens: null
        };
    }

    const produtos = new Map(
        resultado.rows.map(produto => [produto.id, produto])
    );

    const indisponiveis = resultado.rows.filter(
        produto => produto.status_produto !== 'ativo'
    );
    if (indisponiveis.length > 0) {
        const nomes = indisponiveis.map(produto =>
            `${produto.nome} (${produto.status_produto === 'esgotado' ? 'esgotado' : 'desativado'})`
        );
        return {
            erro: `Não é possível comprar: ${nomes.join(', ')}. Remova ${indisponiveis.length === 1 ? 'este item' : 'esses itens'} da sacola.`,
            itens: null
        };
    }

    let totalCentavos = 0;

    const itensCalculados = itens.map(item => {
        const produto = produtos.get(item.produtoId);
        const precoCentavos = Math.round(Number(produto.preco) * 100);
        totalCentavos += precoCentavos * item.quantidade;

        return {
            produtoId: produto.id,
            nome: produto.nome,
            imagem: produto.imagem,
            quantidade: item.quantidade,
            preco: produto.preco
        };
    });

    if (
        !Number.isSafeInteger(totalCentavos) ||
        totalCentavos > LIMITE_TOTAL_CENTAVOS
    ) {
        return {
            erro: 'O valor total da compra excede o limite permitido.',
            itens: null
        };
    }

    return {
        erro: null,
        itens: itensCalculados,
        totalCentavos
    };
}

async function carregarCarrinho(cliente, usuarioId, bloquearAtualizacoes) {
    const carrinho = await cliente.query(
        `SELECT id
         FROM carrinhos
         WHERE usuario_id = $1${bloquearAtualizacoes ? ' FOR UPDATE' : ''}`,
        [usuarioId]
    );

    if (carrinho.rowCount === 0) {
        return { erro: null, itens: [], totalCentavos: 0 };
    }

    const itensSalvos = await cliente.query(
        `SELECT produto_id AS "produtoId", quantidade
         FROM itens_carrinho
         WHERE carrinho_id = $1
         ORDER BY id${bloquearAtualizacoes ? ' FOR SHARE' : ''}`,
        [carrinho.rows[0].id]
    );

    if (itensSalvos.rowCount === 0) {
        return { erro: null, itens: [], totalCentavos: 0 };
    }

    const validacao = validarItensPedido(itensSalvos.rows);
    if (validacao.erro) {
        return { erro: validacao.erro, itens: null };
    }

    return consultarProdutos(
        cliente,
        validacao.itens,
        bloquearAtualizacoes
    );
}

function formatarTotal(totalCentavos) {
    return (totalCentavos / 100).toFixed(2);
}

async function listarFormasPagamento(req, res) {
    try {
        const resultado = await pool.query(
            'SELECT id, nome FROM formas_pagamento ORDER BY id'
        );

        return res.status(200).json({
            formasPagamento: resultado.rows
        });
    } catch (erro) {
        console.error('Erro ao listar formas de pagamento:', erro);
        return res.status(500).json({
            mensagem: 'Não foi possível carregar as formas de pagamento.'
        });
    }
}

async function obterCarrinho(req, res) {
    try {
        const resumo = await carregarCarrinho(
            pool,
            req.usuarioAutenticado.id,
            false
        );
        if (resumo.erro) {
            return res.status(409).json({ erro: resumo.erro });
        }

        return res.status(200).json({
            itens: resumo.itens,
            valorTotal: formatarTotal(resumo.totalCentavos)
        });
    } catch (erro) {
        console.error('Erro ao carregar a sacola do cliente:', erro);
        return res.status(500).json({
            erro: 'Não foi possível carregar a sacola.'
        });
    }
}

async function sincronizarCarrinho(req, res) {
    const validacao = validarItensPedido(
        req.body && req.body.itens,
        true
    );
    if (validacao.erro) {
        return res.status(400).json({ erro: validacao.erro });
    }

    let cliente;

    try {
        cliente = await pool.connect();
        await cliente.query('BEGIN');

        const resumo = validacao.itens.length > 0
            ? await consultarProdutos(cliente, validacao.itens, true)
            : { erro: null, itens: [], totalCentavos: 0 };
        if (resumo.erro) {
            await cliente.query('ROLLBACK');
            return res.status(400).json({ erro: resumo.erro });
        }

        await cliente.query(
            `INSERT INTO carrinhos (usuario_id)
             VALUES ($1)
             ON CONFLICT (usuario_id) DO NOTHING`,
            [req.usuarioAutenticado.id]
        );
        const carrinho = await cliente.query(
            `SELECT id
             FROM carrinhos
             WHERE usuario_id = $1
             FOR UPDATE`,
            [req.usuarioAutenticado.id]
        );

        await cliente.query(
            'DELETE FROM itens_carrinho WHERE carrinho_id = $1',
            [carrinho.rows[0].id]
        );

        for (const item of validacao.itens) {
            await cliente.query(
                `INSERT INTO itens_carrinho (
                    carrinho_id, produto_id, quantidade
                 )
                 VALUES ($1, $2, $3)`,
                [carrinho.rows[0].id, item.produtoId, item.quantidade]
            );
        }

        await cliente.query('COMMIT');
        return res.status(200).json({
            itens: resumo.itens,
            valorTotal: formatarTotal(resumo.totalCentavos)
        });
    } catch (erro) {
        if (cliente) {
            try {
                await cliente.query('ROLLBACK');
            } catch (erroRollback) {
                console.error('Erro ao desfazer sincronização da sacola:', erroRollback);
            }
        }

        console.error('Erro ao sincronizar a sacola:', erro);
        return res.status(500).json({
            erro: 'Não foi possível sincronizar a sacola.'
        });
    } finally {
        if (cliente) {
            cliente.release();
        }
    }
}

async function gerarPixPrevia(req, res) {
    const formaPagamentoId = validarId(req.body && req.body.formaPagamentoId);
    if (!formaPagamentoId) {
        return res.status(400).json({ erro: 'Selecione uma forma de pagamento Pix válida.' });
    }

    try {
        const formaPagamento = await pool.query(
            'SELECT nome FROM formas_pagamento WHERE id = $1',
            [formaPagamentoId]
        );
        if (!formaPagamento.rows[0] || !formaPagamento.rows[0].nome
            .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().includes('pix')) {
            return res.status(400).json({ erro: 'A forma de pagamento selecionada não é Pix.' });
        }

        let configuracaoPix;
        try {
            configuracaoPix = obterConfiguracaoPix();
        } catch (erroConfiguracao) {
            return res.status(503).json({ erro: erroConfiguracao.message });
        }

        const resumo = await carregarCarrinho(pool, req.usuarioAutenticado.id, false);
        if (resumo.erro) return res.status(409).json({ erro: resumo.erro });
        if (resumo.itens.length === 0) {
            return res.status(400).json({ erro: 'A sacola está vazia.' });
        }

        const txid = `L${crypto.randomBytes(8).toString('hex').toUpperCase()}`;
        const pix = gerarPixCopiaECola({
            pedidoId: 1,
            txid,
            valor: formatarTotal(resumo.totalCentavos),
            ...configuracaoPix
        });
        return res.status(200).json({
            pix,
            valorTotal: formatarTotal(resumo.totalCentavos)
        });
    } catch (erro) {
        console.error('Erro ao gerar prévia do Pix:', erro);
        return res.status(500).json({ erro: 'Não foi possível gerar o QR Code Pix.' });
    }
}

async function criarPedido(req, res) {
    const enderecoId = validarId(req.body && req.body.enderecoId);
    const formaPagamentoId = validarId(req.body && req.body.formaPagamentoId);

    if (!enderecoId || !formaPagamentoId) {
        return res.status(400).json({
            erro: 'Selecione um endereço e uma forma de pagamento válidos.'
        });
    }

    let cliente;

    try {
        cliente = await pool.connect();
        await cliente.query('BEGIN');

        const endereco = await cliente.query(
            `SELECT id
             FROM enderecos
             WHERE id = $1 AND usuario_id = $2
             FOR KEY SHARE`,
            [enderecoId, req.usuarioAutenticado.id]
        );
        if (endereco.rowCount === 0) {
            await cliente.query('ROLLBACK');
            return res.status(404).json({
                erro: 'O endereço selecionado não foi encontrado.'
            });
        }

        const formaPagamento = await cliente.query(
            `SELECT id, nome
             FROM formas_pagamento
             WHERE id = $1
             FOR KEY SHARE`,
            [formaPagamentoId]
        );
        if (formaPagamento.rowCount === 0) {
            await cliente.query('ROLLBACK');
            return res.status(400).json({
                erro: 'A forma de pagamento selecionada não está disponível.'
            });
        }

        const formaPagamentoNome = formaPagamento.rows[0].nome;
        const formaPagamentoNormalizada = formaPagamentoNome
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase();
        let configuracaoPix = null;
        let txidPix = null;

        if (formaPagamentoNormalizada.includes('pix')) {
            txidPix = typeof req.body?.pixTxid === 'string' ? req.body.pixTxid : '';
            if (!/^L[A-F0-9]{16}$/.test(txidPix)) {
                await cliente.query('ROLLBACK');
                return res.status(400).json({ erro: 'Gere novamente o QR Code Pix antes de confirmar o pedido.' });
            }
            try {
                configuracaoPix = obterConfiguracaoPix();
            } catch (erroConfiguracao) {
                await cliente.query('ROLLBACK');
                return res.status(503).json({
                    erro: erroConfiguracao.message
                });
            }
        }

        const resumo = await carregarCarrinho(
            cliente,
            req.usuarioAutenticado.id,
            true
        );
        if (resumo.erro) {
            await cliente.query('ROLLBACK');
            return res.status(409).json({ erro: resumo.erro });
        }
        if (resumo.itens.length === 0) {
            await cliente.query('ROLLBACK');
            return res.status(400).json({
                erro: 'A sacola está vazia.'
            });
        }

        if (
            txidPix &&
            Number(req.body?.pixValor) !== Number(formatarTotal(resumo.totalCentavos))
        ) {
            await cliente.query('ROLLBACK');
            return res.status(409).json({
                erro: 'O valor da sacola mudou. Gere novamente o QR Code Pix antes de confirmar.'
            });
        }

        const pedido = await cliente.query(
            `INSERT INTO pedidos (
                usuario_id, endereco_id, forma_pagamento_id, valor_total,
                status_pedido, status_pagamento, pix_txid
             )
             VALUES ($1, $2, $3, $4, 'confirmado', 'aguardando_pagamento', $5)
             RETURNING id, valor_total, status_pedido, status_pagamento`,
            [
                req.usuarioAutenticado.id,
                enderecoId,
                formaPagamentoId,
                formatarTotal(resumo.totalCentavos),
                txidPix
            ]
        );
        const pedidoId = pedido.rows[0].id;
        const pix = configuracaoPix
            ? gerarPixCopiaECola({
                pedidoId,
                txid: txidPix,
                valor: pedido.rows[0].valor_total,
                ...configuracaoPix
            })
            : null;

        for (const item of resumo.itens) {
            await cliente.query(
                `INSERT INTO itens_pedido (
                    pedido_id, produto_id, nome_item, quantidade, preco_unitario
                 )
                 VALUES ($1, $2, $3, $4, $5)`,
                [
                    pedidoId,
                    item.produtoId,
                    item.nome,
                    item.quantidade,
                    item.preco
                ]
            );
        }

        await cliente.query(
            `DELETE FROM itens_carrinho
             WHERE carrinho_id = (
                SELECT id FROM carrinhos WHERE usuario_id = $1
             )`,
            [req.usuarioAutenticado.id]
        );

        await cliente.query('COMMIT');
        return res.status(201).json({
            pedido: pedido.rows[0],
            formaPagamento: formaPagamentoNome,
            pix
        });
    } catch (erro) {
        if (cliente) {
            try {
                await cliente.query('ROLLBACK');
            } catch (erroRollback) {
                console.error('Erro ao desfazer criação do pedido:', erroRollback);
            }
        }

        console.error('Erro ao criar pedido:', erro);
        return res.status(500).json({
            erro: 'Não foi possível registrar o pedido.'
        });
    } finally {
        if (cliente) {
            cliente.release();
        }
    }
}

module.exports = {
    listarFormasPagamento,
    obterCarrinho,
    sincronizarCarrinho,
    gerarPixPrevia,
    criarPedido,
    gerarPixCopiaECola,
    obterConfiguracaoPix
};
