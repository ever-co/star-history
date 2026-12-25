import React from "react"
import Dialog from "./Dialog"
import EmbedMarkdownSection from "./EmbedMarkdownSection"
import { FaTimesCircle } from "react-icons/fa"

interface GenerateEmbedCodeDialogProps {
    show: boolean
    onClose: () => void
}

/**
 * Ever fork: upstream asked for the visitor's GitHub token here and built an iframe to /embed.
 * This instance has no /embed page and needs no visitor token, so that code never worked.
 * The /svg image works in a README and in any web page.
 */
const GenerateEmbedCodeDialog: React.FC<GenerateEmbedCodeDialogProps> = ({ onClose }) => (
    <Dialog>
        <div className="dialog-panel">
            <header className="dialog-header">
                <span className="dialog-title">Embed Chart</span>
                <FaTimesCircle className="dialog-close" onClick={onClose} />
            </header>
            <main className="dialog-body">
                <EmbedMarkdownSection />
            </main>
        </div>
    </Dialog>
)

export default GenerateEmbedCodeDialog
